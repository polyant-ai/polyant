// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExceptionFilter, Catch, ArgumentsHost, HttpException } from "@nestjs/common";
import type { Request, Response } from "express";
import { redactWebhookPath } from "./redact-webhook-path.js";
import { createLogger } from "../../utils/create-logger.js";
import { errMsg } from "../../utils/error.js";

const log = createLogger();

/** A response body shaped like NestJS's default HttpException JSON payload. */
interface ErrorResponseBody {
  statusCode: number;
  message: string;
  error?: string;
}

interface HandledError {
  status: number;
  body: ErrorResponseBody | Record<string, unknown>;
}

/**
 * Log and answer an `HttpException` as-is: status and body are preserved
 * verbatim (NestJS exceptions are already client-safe by construction).
 */
function handleHttpException(exception: HttpException, method: string, path: string): HandledError {
  const status = exception.getStatus();
  const body = exception.getResponse();
  // A 4xx is the client's mistake or a refusal working as meant: a warning. Errors are the server's own failures.
  const line = `[${method}] ${path} -> ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`;
  if (status >= 500) console.error(line);
  else log.warn("http", line);
  return {
    status,
    body: typeof body === "string" ? { statusCode: status, message: body } : (body as Record<string, unknown>),
  };
}

/**
 * Errors raised by Express middleware (body-parser: 413 too large, 415
 * unsupported charset, 400 malformed JSON) follow the http-errors convention:
 * a 4xx `status` plus `expose: true`, which is the library's own statement that
 * the message is safe for the client. Anything not marked that way stays
 * generic.
 */
function exposedClientError(exception: unknown): { status: number; message: string } | null {
  if (typeof exception !== "object" || exception === null) return null;
  const e = exception as { expose?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const status = typeof e.status === "number" ? e.status : e.statusCode;
  if (e.expose !== true || typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 499) {
    return null;
  }
  return { status, message: typeof e.message === "string" ? e.message : "Request error" };
}

function handleExposedClientError(error: { status: number; message: string }, method: string, path: string): HandledError {
  log.warn("http", `[${method}] ${path} -> ${error.status}: ${error.message}`);
  return { status: error.status, body: { statusCode: error.status, message: error.message } };
}

/**
 * TypeError / RangeError on a request that carried a body almost always
 * indicate a malformed body (wrong shape, missing key, wrong types) hitting a
 * controller that assumed the right shape, where no schema validates it yet.
 * On a request without a body there is nothing the client got wrong, so the
 * same error is the server's own bug and answers 500. Surfaced as 400 with a
 * GENERIC client message — the raw
 * `.message` can include internal property paths (`Cannot read properties
 * of undefined (reading 'sections')`), which is information disclosure that
 * aids endpoint enumeration. The real message is logged server-side only.
 */
function handleValidationError(exception: TypeError | RangeError, method: string, path: string): HandledError {
  log.warn("http", `[${method}] ${path} -> 400 (validation): ${exception.message}`);
  return {
    status: 400,
    body: { statusCode: 400, message: "Invalid request body", error: "Bad Request" },
  };
}

const MAX_CAUSE_DEPTH = 3;

/**
 * The errors a wrapper carries in `cause`, outermost first: each by its class
 * and, when it has one, its driver code (SQLSTATE, ECONNREFUSED). Drizzle's
 * "Failed query" message names the query but not why Postgres rejected it;
 * that reason is the cause's SQLSTATE. A cause's message is never logged here:
 * a nested query error carries its parameter values, and Postgres quotes the
 * offending value in some of its own messages. Both are row content.
 */
function describeCause(exception: unknown): string {
  const reasons: string[] = [];
  let cause: unknown = exception instanceof Error ? exception.cause : undefined;
  while (cause !== undefined && cause !== null && reasons.length < MAX_CAUSE_DEPTH) {
    const code = typeof cause === "object" && "code" in cause ? cause.code : undefined;
    const name = cause instanceof Error ? cause.constructor.name : typeof cause;
    reasons.push(typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? `[${code}] ${name}` : name);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return reasons.length ? ` | cause: ${reasons.join(" <- ")}` : "";
}

/**
 * drizzle-orm's query error reads "Failed query: <sql>\nparams: <values>":
 * only the parameterised SQL is logged, as `utils/create-logger.ts` does.
 */
function withoutQueryParams(message: string): string {
  return message.startsWith("Failed query:") ? message.split("\nparams:")[0]! : message;
}

/** Unknown error — logged server-side, never leaked to the client. */
function handleUnknownError(exception: unknown, method: string, path: string): HandledError {
  const errorMessage = withoutQueryParams(errMsg(exception)) + describeCause(exception);
  console.error(`[${method}] ${path} -> 500 (unhandled): ${errorMessage}`);
  return {
    status: 500,
    body: { statusCode: 500, message: "Internal server error" },
  };
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const method = request.method;
    // Webhook routes carry their sole authentication credential in the path
    // itself (a Twilio API-Key-mode secret, a Room event-source token), and
    // this filter's log lines are teed to a plaintext, 14-day-retention log
    // file by `installFileLogger()` — so the path must be redacted before it
    // is ever interpolated into a log line, in EVERY branch below.
    const path = redactWebhookPath(request.url);

    const { status, body } = this.resolve(exception, method, path, request.body !== undefined);
    response.status(status).json(body);
  }

  /** Dispatch to the branch-specific handler and shape the response body. */
  private resolve(exception: unknown, method: string, path: string, carriedBody: boolean): HandledError {
    if (exception instanceof HttpException) {
      return handleHttpException(exception, method, path);
    }
    const exposed = exposedClientError(exception);
    if (exposed) {
      return handleExposedClientError(exposed, method, path);
    }
    if (carriedBody && (exception instanceof TypeError || exception instanceof RangeError)) {
      return handleValidationError(exception, method, path);
    }
    return handleUnknownError(exception, method, path);
  }
}

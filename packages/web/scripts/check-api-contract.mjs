// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Compares what each `api.*` call in `src/lib/api.ts` says it receives with what
 * the engine's controller returns, once written as JSON.
 *
 * The response types in `src/lib/api-types.ts` are written by hand. This script
 * pairs every call with its controller method by HTTP method and path, writes one
 * assignment per pair into a virtual TypeScript file, and lets the compiler judge
 * it: a field the panel declares and the engine does not send fails.
 *
 * Run: `pnpm --filter @polyant/web run check:api-contract`
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Calls that do not read a JSON body: an event stream's address and three file downloads. */
const NOT_JSON = new Set([
  "conversations.liveUrl", "exportImport.exportInstance", "exportImport.exportSkill", "exportImport.exportSkills",
]);

/**
 * Calls where the panel names the values a text field can hold (a role, a source)
 * and the engine's type, read from the database, only says `string`. The shape is
 * still compared. An entry that is no longer needed fails the check.
 */
const LITERALS = new Set([
  "members.list", // roleKey
  "tools.list", "tools.update", // source
  "knowledge.list", "knowledge.get", // source, status
  "conversations.messageDebug", // path.intermediateText
]);

const WEB = path.join(import.meta.dirname, "..");
const ENGINE = path.join(WEB, "../engine/src");
const API = path.join(WEB, "src/lib/api.ts");
const CHECK = path.join(WEB, "api-contract.check.ts");

const parse = (file) => ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
const segments = (url) => url.split("?")[0].split("/").filter(Boolean);
const decorators = (node) => (ts.getDecorators(node) ?? []).map((d) => d.expression).filter(ts.isCallExpression);

/** Every HTTP route of the engine, read from its controllers' decorators. */
function engineRoutes() {
  const routes = [];
  for (const name of fs.readdirSync(ENGINE, { recursive: true }).filter((f) => f.endsWith(".controller.ts"))) {
    const file = path.join(ENGINE, name);
    for (const cls of parse(file).statements.filter(ts.isClassDeclaration)) {
      const controller = decorators(cls).find((d) => d.expression.getText() === "Controller");
      if (!controller) continue;
      for (const member of cls.members.filter(ts.isMethodDeclaration)) {
        for (const decorator of decorators(member)) {
          const verb = decorator.expression.getText();
          if (!/^(Get|Post|Put|Patch|Delete)$/.test(verb)) continue;
          const parts = segments(`${controller.arguments[0]?.text ?? ""}/${decorator.arguments[0]?.text ?? ""}`);
          const type = `import("${file.replace(/\.ts$/, "")}").${cls.name.text}["${member.name.getText()}"]`;
          routes.push({ method: verb.toUpperCase(), parts, type });
        }
      }
    }
  }
  return routes;
}

/** The path of a call, with `:` for each interpolated value; null when it is not a literal. */
function urlOf(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTaggedTemplateExpression(node)) return urlOf(node.template);
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => `:${s.literal.text}`).join("");
  if (ts.isCallExpression(node) && node.expression.getText() === "withQuery") return urlOf(node.arguments[0]);
  return null;
}

/** Every method of the `api` object, with the request it makes. */
function apiCalls(node, prefix = []) {
  return node.properties.filter(ts.isPropertyAssignment).flatMap((property) => {
    const names = [...prefix, property.name.getText()];
    if (ts.isObjectLiteralExpression(property.initializer)) return apiCalls(property.initializer, names);
    let request;
    const find = (n) => {
      if (ts.isCallExpression(n) && n.expression.getText() === "request") request ??= n;
      else ts.forEachChild(n, find);
    };
    find(property.initializer);
    const init = request?.arguments[1]?.getText() ?? "";
    const method = /^json\(\s*"(\w+)"/.exec(init)?.[1] ?? /method:\s*"(\w+)"/.exec(init)?.[1] ?? "GET";
    return [{ name: names.join("."), method, url: request && urlOf(request.arguments[0]) }];
  });
}

/** `Json` is a value after JSON; `Widen` forgets which literals a string, number or boolean may be. */
const TYPES = `
type Json<T> = unknown extends T ? T : T extends Date ? string : T extends string | number | boolean | null | undefined ? T
  : T extends readonly (infer U)[] ? Json<U>[] : T extends object ? { [K in keyof T]: Json<T[K]> } : never;
type Widen<T> = unknown extends T ? T : T extends string ? string : T extends number ? number : T extends boolean ? boolean
  : T extends null | undefined ? T : T extends readonly (infer U)[] ? Widen<U>[] : { [K in keyof T]: Widen<T[K]> };
`;

const failures = [];
const routes = engineRoutes();
const apiObject = parse(API).statements.filter(ts.isVariableStatement).flatMap((s) => [...s.declarationList.declarations])
  .find((d) => d.name.getText() === "api").initializer;
let source = `import type { api } from "./src/lib/api";\n${TYPES}`;
const checks = [];
for (const call of apiCalls(apiObject)) {
  const parts = segments(call.url ?? "");
  const matches = routes.filter(
    (r) => r.method === call.method && r.parts.length === parts.length
      && r.parts.every((part, i) => (part.startsWith(":") ? parts[i].startsWith(":") : part === parts[i])),
  );
  if (NOT_JSON.delete(call.name)) continue;
  if (matches.length !== 1) {
    failures.push(`api.${call.name}: ${matches.length} engine routes answer ${call.method} ${call.url}`);
    continue;
  }
  const declared = `Awaited<ReturnType<typeof api.${call.name}>>`;
  const sent = `Json<Awaited<ReturnType<${matches[0].type}>>>`;
  for (const literal of [false, true]) {
    source += literal ? `(null! as ${sent}) satisfies ${declared};\n` : `(null! as Widen<${sent}>) satisfies Widen<${declared}>;\n`;
    checks.push({ name: call.name, literal });
  }
}

const { options } = ts.parseJsonConfigFileContent(
  { extends: "./tsconfig.json", compilerOptions: { incremental: false, experimentalDecorators: true } }, ts.sys, WEB,
);
const host = ts.createCompilerHost(options);
const { fileExists, getSourceFile } = host;
host.fileExists = (file) => file === CHECK || fileExists(file);
host.getSourceFile = (file, ...rest) =>
  file === CHECK ? ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) : getSourceFile(file, ...rest);
const program = ts.createProgram([CHECK], options, host);
const file = program.getSourceFile(CHECK);
const diagnostics = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)];
const firstCheck = file.statements.length - checks.length;
const failed = new Map(checks.map((check) => [check, null]));
for (const diagnostic of diagnostics) {
  const check = checks[file.statements.findIndex((s) => diagnostic.start < s.end) - firstCheck];
  if (!check) throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  failed.set(check, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n  "));
}
for (let i = 0; i < checks.length; i += 2) {
  const { name } = checks[i];
  const [shape, literal] = [failed.get(checks[i]), failed.get(checks[i + 1])];
  const accepted = LITERALS.delete(name);
  if (shape) failures.push(`api.${name}: the engine sends another shape\n  ${shape}`);
  else if (literal && !accepted) failures.push(`api.${name}: the engine's type allows other values\n  ${literal}`);
  else if (!literal && accepted) failures.push(`api.${name}: matches now, remove it from LITERALS`);
}
for (const name of [...LITERALS, ...NOT_JSON]) failures.push(`${name}: no such call, or not compared: remove the exception`);

if (failures.length > 0) {
  console.error(`${failures.join("\n\n")}\n\n${failures.length} of the panel's response types do not match the engine.`);
  process.exit(1);
}
console.log(`${checks.length / 2} response types match the engine's controllers.`);

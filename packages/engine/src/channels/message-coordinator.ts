// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { createLogger, shouldLog } from "../utils/create-logger.js";
import type { IncomingMessage, OutgoingMessage, TurnBurst, TurnResult } from "./types.js";
import type { MessageTimingSettings } from "../instances/agent-settings.js";
import { trackBackgroundTurn } from "./background-turns.js";
import { contactConversationId } from "./outbound-conversation.js";
import { AuthorityLostError, deliverUnder, finishRun, runOutcome, type RunOutcome, type TurnAuthority } from "./turn-authority.js";

const log = createLogger();

/**
 * Per-conversation coordinator for inbound messaging channels that tend to
 * receive user messages in quick fragmented bursts (WhatsApp, Telegram).
 *
 * Design (cancel-and-restart with soft-debounce + delayed typing):
 *
 * 1. First fragment arrives → arm two timers:
 *    - typingTimer at `typingDelayMs` (default 1500ms)
 *    - pipelineTimer at `softDebounceMs` (default 2000ms)
 * 2. Additional fragments within the soft-debounce window → append to buffer
 *    and reset both timers (sliding).
 * 3. typingTimer fires → invoke `sendTyping(lastSid)` once for this burst.
 * 4. pipelineTimer fires → invoke the real handler with concatenated text and
 *    an AbortSignal.
 * 5. A fragment that arrives AFTER the pipeline has started → abort the in-flight
 *    pipeline and re-arm the pipelineTimer (another soft-debounce window starts).
 * 6. If `maxRestarts` is reached, subsequent fragments no longer cancel — they
 *    accumulate and are flushed in a new pipeline once the current one finishes.
 * 7. The same holds once the in-flight pipeline has started a tool: a cancelled
 *    run is not saved, so what the tool did (a booking) would be missing from
 *    the history the restarted run reads, and the same words could do it again.
 *    The run goes on and is saved; the new fragments get a run of their own
 *    after it. No tool starts in a run once it is cancelled.
 * 8. And once the run begins saving its turn: from then on its reply is in the
 *    history, so it is the reply the contact receives. Cancelling it there
 *    would keep a reply nobody got and save its fragments a second time.
 *
 * Rationale: delayed typing gives a human-like "starting to think" latency,
 * while cancel-and-restart keeps the pipeline responsive to updated intent
 * without paying the full 3–5s debounce of the classic design.
 */

export interface MessageCoordinatorOptions {
  /**
   * The three timings for the agent this message belongs to: the coalescing
   * window, the typing-indicator delay, and the cap on cancel-and-restart
   * cycles. They were three fixed numbers, taken once at construction from
   * `MESSAGE_SOFT_DEBOUNCE_MS` / `MESSAGE_TYPING_DELAY_MS` /
   * `MESSAGE_MAX_RESTARTS` — one answer for every agent on the installation,
   * for a question a support agent and a booking agent answer differently.
   *
   * Resolved ONCE per burst, when the state is created, and held on it: a burst
   * belongs to one conversation and therefore to one agent, so re-resolving per
   * fragment would ask the same question of the same agent several times and
   * could change the window mid-burst.
   */
  resolveTimings: (msg: IncomingMessage) => Promise<MessageTimingSettings>;
  /** The real message handler (pipeline). Invoked once per flush with the concatenated text. */
  handler: (msg: IncomingMessage, signal: AbortSignal) => Promise<TurnResult>;
  /** Channel send callback used after a flush to deliver the response. */
  sendOutbound: (
    instanceSlug: string,
    channelType: string,
    channelId: string,
    text: string,
  ) => Promise<void>;
  /**
   * Optional typing-indicator callback. Called once per burst after `typingDelayMs`
   * with the instance/channel info and the most recent inbound message SID
   * (needed for WhatsApp/Twilio).
   */
  sendTyping?: (
    instanceSlug: string,
    channelType: string,
    channelId: string,
    messageSid?: string,
  ) => Promise<void>;
}

interface ConversationState {
  /** The agent's timings, resolved when the burst started and stable for it. */
  timings: MessageTimingSettings;
  /** Ordered list of fragment texts awaiting pipeline dispatch. */
  buffer: string[];
  /** The seed IncomingMessage of the current burst (preserves metadata). */
  seed: IncomingMessage;
  /** Most recent inbound message SID (Twilio) — used by `sendTyping`. */
  lastSid: string | undefined;
  /** Aggregated attachments from all fragments received so far in this burst. */
  attachments: NonNullable<IncomingMessage["attachments"]>;
  /** Scheduled typing fire (null if already fired or not yet armed). */
  typingTimer: ReturnType<typeof setTimeout> | null;
  /** Whether `sendTyping` was already invoked for this burst. */
  typingSent: boolean;
  /** Scheduled pipeline fire (null if pipeline already running). */
  pipelineTimer: ReturnType<typeof setTimeout> | null;
  /** Current in-flight pipeline controller (null if idle). */
  currentAbort: AbortController | null;
  /** Number of consecutive aborts triggered by newly-arrived fragments. */
  restartCount: number;
  /**
   * The in-flight pipeline has passed a point of no return (a tool started, or
   * it began saving the turn): it is no longer cancelled, its fragments wait for it.
   */
  uncancellable: boolean;
  /** Serialization chain for pipeline runs on the same conversation. */
  flushChain: Promise<unknown>;
  /** Shared by every run of this burst (see `IncomingMessage.burst`). */
  burst: TurnBurst;
  /** What the burst did, logged once when it closes. */
  stats: { fragments: number; runs: number; restarts: number; startedAt: number; lastFragmentAt: number; gapsMs: number[] };
  /**
   * Ends the burst's entry in the background-turn tracker. The adapter has
   * already acknowledged these fragments, so shutdown waits for the burst —
   * its debounce window, its pipeline runs and its reply — to finish.
   */
  settle: () => void;
}

function defaultKey(msg: IncomingMessage): string {
  return contactConversationId(msg.instanceId, msg.channelType, msg.channelId);
}

function extractMessageSid(msg: IncomingMessage): string | undefined {
  const sid = msg.metadata?.messageSid;
  return typeof sid === "string" && sid.length > 0 ? sid : undefined;
}

export class MessageCoordinator {
  private readonly states = new Map<string, ConversationState>();
  /**
   * Bursts whose state is being installed right now, by key.
   *
   * `states` alone cannot answer "is a burst starting?": installing a state
   * needs the agent's timings, which come from a DB read, so there is a window
   * in which a conversation has a burst but no entry in `states` yet.
   */
  private readonly starting = new Map<string, Promise<void>>();

  // No constructor validation of the timings any more: they no longer arrive
  // here as numbers. Both sources that produce them are already constrained —
  // Zod refuses a negative env var at boot, and the migration's CHECK refuses a
  // negative column — so a guard here would only ever catch a test's own
  // resolver.
  constructor(private readonly opts: MessageCoordinatorOptions) {}

  /**
   * Entry point called on every inbound message. Returns synchronously with
   * `{ text: "" }` — the channel adapter must NOT treat the empty text as the
   * reply. The real response is delivered later via `sendOutbound`.
   */
  async onMessage(msg: IncomingMessage): Promise<OutgoingMessage> {
    const key = defaultKey(msg);

    // Wait out a start already in flight for this conversation. Two fragments
    // arriving as two concurrent webhook requests both used to see no state,
    // both awaited the timings read, and both installed one — the second
    // `states.set` overwriting the first, whose fragment was then never
    // delivered. A failed read is swallowed on purpose: the fragment that owns
    // it reports the failure to its own adapter, and this one falls through and
    // starts the burst itself rather than inheriting someone else's error.
    const pending = this.starting.get(key);
    if (pending) await pending.catch(() => {});

    const state = this.states.get(key);

    if (!state) {
      // Awaited, not fired and forgotten: the adapter is already awaiting this
      // call, and resolving the timings before the first timer is armed is what
      // keeps a burst from starting on one window and continuing on another.
      await this.startBurst(key, msg);
      return { text: "" };
    }

    // Append fragment to the burst
    state.buffer.push(msg.text);
    const now = Date.now();
    state.stats.fragments++;
    state.stats.gapsMs.push(now - state.stats.lastFragmentAt);
    state.stats.lastFragmentAt = now;
    const sid = extractMessageSid(msg);
    if (sid) state.lastSid = sid;
    if (msg.attachments?.length) state.attachments.push(...msg.attachments);

    if (state.currentAbort) {
      // Pipeline in flight — decide whether to abort and restart, or accumulate.
      if (state.restartCount < state.timings.maxRestarts && !state.uncancellable) {
        state.currentAbort.abort();
        state.currentAbort = null;
        state.restartCount++;
        state.stats.restarts++;
        // Fragments under processing are restored into the buffer by the flushChain
        // catch branch (see doFlush). We just re-arm the pipeline timer here.
        this.armPipelineTimer(key);
      }
      // else: degraded, or past a point of no return — keep fragment in buffer; a new
      // pipeline will be armed by finalizePipeline() once the current run completes.
    } else {
      // Pipeline not yet started — reset sliding timers.
      this.armPipelineTimer(key);
      if (!state.typingSent) this.armTypingTimer(key);
    }

    return { text: "" };
  }

  /** Shut down: clear all timers, abort in-flight pipelines, drop buffered state. */
  shutdown(): void {
    for (const state of this.states.values()) {
      if (state.typingTimer) clearTimeout(state.typingTimer);
      if (state.pipelineTimer) clearTimeout(state.pipelineTimer);
      if (state.currentAbort) state.currentAbort.abort();
      state.settle();
    }
    this.states.clear();
  }

  // -- internals -------------------------------------------------------------

  /**
   * Start a burst, atomically with respect to concurrent fragments.
   *
   * The pending promise is registered in the SAME synchronous tick that found
   * no state — `installState` runs up to its first `await` and returns, and
   * nothing between the `starting.get` in `onMessage` and the `starting.set`
   * here yields — so a second fragment sees either the installed state or this
   * promise, never neither.
   */
  private startBurst(key: string, msg: IncomingMessage): Promise<void> {
    const pending = this.installState(key, msg);
    this.starting.set(key, pending);
    return pending.finally(() => this.starting.delete(key));
  }

  private async installState(key: string, msg: IncomingMessage): Promise<void> {
    const timings = await this.opts.resolveTimings(msg);
    let settle!: () => void;
    trackBackgroundTurn(new Promise<void>((resolve) => (settle = resolve)));
    const state: ConversationState = {
      timings,
      buffer: [msg.text],
      seed: msg,
      lastSid: extractMessageSid(msg),
      attachments: msg.attachments ? [...msg.attachments] : [],
      typingTimer: null,
      typingSent: false,
      pipelineTimer: null,
      currentAbort: null,
      restartCount: 0,
      uncancellable: false,
      flushChain: Promise.resolve(),
      burst: { id: randomUUID() },
      stats: { fragments: 1, runs: 0, restarts: 0, startedAt: Date.now(), lastFragmentAt: Date.now(), gapsMs: [] },
      settle,
    };
    this.states.set(key, state);
    this.armPipelineTimer(key);
    this.armTypingTimer(key);
  }

  private armPipelineTimer(key: string): void {
    const state = this.states.get(key);
    if (!state) return;
    if (state.pipelineTimer) clearTimeout(state.pipelineTimer);
    state.pipelineTimer = setTimeout(() => this.onPipelineTimer(key), state.timings.softDebounceMs);
  }

  private armTypingTimer(key: string): void {
    const state = this.states.get(key);
    if (!state) return;
    if (state.typingTimer) clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => this.onTypingTimer(key), state.timings.typingDelayMs);
  }

  private onTypingTimer(key: string): void {
    const state = this.states.get(key);
    if (!state || state.typingSent) return;
    state.typingSent = true;
    state.typingTimer = null;
    if (!this.opts.sendTyping) return;
    this.opts
      .sendTyping(
        state.seed.instanceId,
        state.seed.channelType,
        state.seed.channelId,
        state.lastSid,
      )
      .catch((err) =>
        log.error("coordinator", `sendTyping failed for ${state.seed.channelType}:${state.seed.channelId}`, err),
      );
  }

  private onPipelineTimer(key: string): void {
    const state = this.states.get(key);
    if (!state) return;
    state.pipelineTimer = null;

    // The controller exists from now, so a fragment arriving while this run
    // waits for the previous one still supersedes it.
    const abortController = new AbortController();
    state.currentAbort = abortController;
    const signal = abortController.signal;

    state.flushChain = state.flushChain
      .then(() => {
        // Superseded before it started: its fragments are still in the buffer,
        // for the run that replaced it.
        if (signal.aborted) return;

        // Snapshot the fragments to process + clear the buffer HERE, once the
        // previous run has settled. An aborted run puts its fragments back only
        // when it finishes unwinding, which can take longer than the debounce;
        // a snapshot taken when the timer fired would miss them, this run would
        // answer the new fragment alone and a third run the old ones. New
        // fragments arriving during the run go to the fresh buffer; on abort,
        // the snapshot is restored.
        const fragments = [...state.buffer];
        state.buffer = [];
        const burstAttachments = state.attachments.length > 0 ? [...state.attachments] : undefined;
        state.attachments = [];
        if (fragments.length === 0) {
          this.finalizePipeline(key, state, signal);
          return;
        }

        state.uncancellable = false;
        state.stats.runs++;
        // Asked right before each tool and right before the turn is saved: a
        // cancelled run does neither, and one that does either is not cancelled.
        // The check and the flag share one tick, so no fragment falls in between.
        const pointOfNoReturn = () => {
          if (signal.aborted) return false;
          if (state.currentAbort?.signal === signal) state.uncancellable = true;
          return true;
        };
        const combined: IncomingMessage = {
          ...state.seed,
          text: fragments.join("\n"),
          fragments,
          attachments: burstAttachments,
          toolGate: pointOfNoReturn,
          commitGate: pointOfNoReturn,
          burst: state.burst,
        };
        return this.doFlush(key, state, combined, signal, fragments, burstAttachments);
      })
      .catch((err) => {
        log.error("coordinator", `flushChain unhandled error for ${key}`, err);
      });
  }

  private async doFlush(
    key: string,
    state: ConversationState,
    combined: IncomingMessage,
    signal: AbortSignal,
    fragments: string[],
    burstAttachments: IncomingMessage["attachments"],
  ): Promise<void> {
    const authority = combined.turnAuthority;
    let response: TurnResult;
    try {
      response = await this.opts.handler(combined, signal);
    } catch (err) {
      // Only this burst's own signal means "superseded, run again later". Any other
      // error, a provider timeout or an SDK error that mentions an abort included,
      // ends the run as failed so the conversation does not wait for a next message.
      if (signal.aborted) {
        this.restoreOnAbort(state, fragments, burstAttachments, signal);
        return;
      }
      if (err instanceof AuthorityLostError) {
        log.warn("coordinator", `run stopped for ${combined.channelType} on ${combined.instanceId}: ${err.message}`);
      } else {
        log.error("coordinator", `handler error for ${combined.channelType}:${combined.channelId}`, err);
        if (authority) await this.finish(authority, "failed");
      }
      this.finalizePipeline(key, state, signal);
      return;
    }

    // Another abort may have landed while awaiting the handler — treat it the same.
    if (signal.aborted) {
      this.restoreOnAbort(state, fragments, burstAttachments, signal);
      return;
    }

    let outcome: RunOutcome | undefined = authority ? runOutcome(response) : undefined;
    if (response.text) {
      const text = response.text;
      try {
        const send = () => this.opts.sendOutbound(combined.instanceId, combined.channelType, combined.channelId, text);
        if (!authority) await send();
        else {
          await deliverUnder(authority, async (attempt) => {
            await attempt({ index: 0, text });
            await send();
          });
        }
      } catch (err) {
        if (err instanceof AuthorityLostError) {
          log.warn("coordinator", `reply not sent for ${combined.channelType} on ${combined.instanceId}: ${err.message}`);
          outcome = undefined;
        } else {
          // Adapter errors (e.g. grammY) can carry the reply text in their payload:
          // the full object is debug only.
          log.error("coordinator", `sendOutbound failed for ${combined.channelType}:${combined.channelId}`, err);
          if (shouldLog("debug")) console.debug("[coordinator] sendOutbound error detail:", err);
          outcome = "failed";
        }
      }
    }
    if (authority && outcome) await this.finish(authority, outcome);

    this.finalizePipeline(key, state, signal);
  }

  /** Tells the run's authority how it ended; a failure to record it is logged, never the burst's. */
  private async finish(authority: TurnAuthority, outcome: RunOutcome): Promise<void> {
    await finishRun(authority, outcome).catch((err) => log.error("coordinator", "could not record how a run ended", err));
  }

  /** On abort: restore the in-flight fragments/attachments to the head of the buffer. */
  private restoreOnAbort(
    state: ConversationState,
    fragments: string[],
    burstAttachments: IncomingMessage["attachments"],
    signal: AbortSignal,
  ): void {
    state.buffer = [...fragments, ...state.buffer];
    if (burstAttachments?.length) {
      state.attachments = [...burstAttachments, ...state.attachments];
    }
    if (state.currentAbort?.signal === signal) state.currentAbort = null;
  }

  /**
   * After a successful (or errored, non-aborted) run, clear in-flight state.
   * If fragments accumulated during the run (degraded mode), arm a new pipeline.
   * Otherwise, delete the conversation state entirely.
   */
  private finalizePipeline(key: string, state: ConversationState, signal: AbortSignal): void {
    if (state.currentAbort?.signal === signal) state.currentAbort = null;
    state.restartCount = 0;
    state.uncancellable = false;
    state.typingSent = false;
    state.lastSid = undefined;
    // A completed run saved the first turn: no later run treats it as one.
    state.burst.conversationStart = undefined;

    if (state.buffer.length > 0) {
      this.armPipelineTimer(key);
      if (state.timings.typingDelayMs > 0) this.armTypingTimer(key);
    } else {
      if (state.typingTimer) clearTimeout(state.typingTimer);
      if (state.pipelineTimer) clearTimeout(state.pipelineTimer);
      this.states.delete(key);
      state.settle();
      this.logBurst(state);
    }
  }

  /**
   * One line per burst, the data `softDebounceMs` and `maxRestarts` are chosen
   * from: how many fragments, how far apart, how many runs and restarts. Stable
   * identifiers only, never the contact's address.
   */
  private logBurst(state: ConversationState): void {
    const { fragments, runs, restarts, startedAt, gapsMs } = state.stats;
    log.info(
      "coordinator",
      `burst closed for ${state.seed.instanceId}/${state.seed.channelType} (${state.burst.id}): ` +
        `fragments=${fragments} runs=${runs} restarts=${restarts} gapsMs=[${gapsMs.join(",")}] spanMs=${Date.now() - startedAt}`,
    );
  }
}

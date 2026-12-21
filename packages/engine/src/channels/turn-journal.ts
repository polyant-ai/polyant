// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";

/** A tool call as the journal records it, before it runs. */
export interface ToolCallRecord {
  /** Stable for this call of this run: from the run, the model step and the call's index in it. */
  readonly idempotencyKey: string;
  /** Provider id for pairing the call and result in conversation history. */
  readonly toolCallId?: string;
  readonly step: number;
  readonly index: number;
  readonly toolName: string;
  readonly input: unknown;
}

/** How a recorded tool call ended. */
export type ToolCallOutcome = { readonly output: unknown } | { readonly error: string };

/** A tool call that ran, with how it ended. */
export interface CompletedToolCall extends ToolCallRecord {
  readonly outcome: ToolCallOutcome;
}

/**
 * The record of one run of a turn: the tool calls it made, each written
 * before the tool starts and closed with its outcome. A run may ask the model
 * more than once (a hook asks for the reply again); every such pass belongs to
 * the same run, and its model steps are counted across all of them.
 */
export interface TurnJournal {
  /** Identifies the run; the idempotency keys of its calls derive from it. */
  readonly runId: string;
  /**
   * Where a tool call sits in the run, taken synchronously as the call starts.
   * A model step is told apart by how many messages the model was sent for it:
   * a value not seen before in this pass is the run's next step, and each call
   * of a step takes the next index in it.
   */
  position(messagesSent: number): { step: number; index: number };
  /** Called once the tool is admitted and before it runs; the tool runs after this resolves. */
  beginToolCall(call: Omit<ToolCallRecord, "idempotencyKey">): Promise<ToolCallRecord>;
  /** How the call ended. Not awaited by the caller. */
  endToolCall(call: ToolCallRecord, outcome: ToolCallOutcome): void;
  /** The calls of this run that ran to an outcome, in the order they started. */
  completedToolCalls(): readonly CompletedToolCall[];
  /** The model is asked again for the same turn: a new pass of the run. */
  startPass(): void;
}

/** The idempotency key of a run's call: never the provider's call id, which changes when the model is asked again. */
export function idempotencyKeyOf(runId: string, step: number, index: number): string {
  return `${runId}.${step}.${index}`;
}

/** A journal kept in memory for the life of the turn. */
export function inMemoryTurnJournal(runId: string = randomUUID()): TurnJournal {
  let nextStep = 0;
  /** This pass's steps: messages sent → step number and the calls seen in it so far. */
  let steps = new Map<number, { step: number; calls: number }>();
  const started: ToolCallRecord[] = [];
  const outcomes = new Map<ToolCallRecord, ToolCallOutcome>();
  return {
    runId,
    position(messagesSent) {
      let at = steps.get(messagesSent);
      if (!at) {
        at = { step: nextStep++, calls: 0 };
        steps.set(messagesSent, at);
      }
      return { step: at.step, index: at.calls++ };
    },
    async beginToolCall(call) {
      const record: ToolCallRecord = { ...call, idempotencyKey: idempotencyKeyOf(runId, call.step, call.index) };
      started.push(record);
      return record;
    },
    endToolCall(call, outcome) {
      outcomes.set(call, outcome);
    },
    completedToolCalls() {
      return started.flatMap((call) => {
        const outcome = outcomes.get(call);
        return outcome ? [{ ...call, outcome }] : [];
      });
    },
    startPass() {
      steps = new Map();
    },
  };
}

/** What a journal is opened for. */
export interface TurnJournalTurn {
  readonly instanceId: string;
  readonly conversationId?: string;
}

/** Opens the journal of a turn's run. */
export type TurnJournalSource = (turn: TurnJournalTurn) => TurnJournal;

let source: TurnJournalSource = () => inMemoryTurnJournal();

/** The journal for a new run of a turn. */
export function openTurnJournal(turn: TurnJournalTurn): TurnJournal {
  return source(turn);
}

/** Replace where turns' journals come from. */
export function setTurnJournalSource(next: TurnJournalSource): void {
  source = next;
}

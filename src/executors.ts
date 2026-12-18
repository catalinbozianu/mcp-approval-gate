import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Action } from "./gate.js";

/**
 * Runs an approved action. The gate calls execute() at most once per action,
 * so an executor does not need its own dedupe. It should still pass
 * action.idempotencyKey to the downstream API when the API supports it.
 */
export interface Executor {
  execute(action: Action): Promise<unknown>;
}

/** Maps action kinds to executors. A kind with no executor is refused at request time. */
export type ExecutorRegistry = Record<string, Executor>;

/**
 * Demo executor: appends the action to a local JSONL "outbox" file instead of
 * sending anything. Swap it for a real email, chat, deploy or payment client.
 */
export class OutboxExecutor implements Executor {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
  }

  async execute(action: Action): Promise<unknown> {
    const line = {
      at: new Date().toISOString(),
      id: action.id,
      kind: action.kind,
      target: action.target,
      payload: action.payload,
    };
    appendFileSync(this.file, JSON.stringify(line) + "\n");
    return { delivered: "outbox", file: this.file };
  }
}

/** Read-only demo executor: returns a canned answer and has no side effects. */
export class EchoExecutor implements Executor {
  async execute(action: Action): Promise<unknown> {
    return { echo: action.payload, target: action.target };
  }
}

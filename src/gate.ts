import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecutorRegistry } from "./executors.js";
import { decide, type Policy } from "./policy.js";

export type Status = "pending" | "denied" | "rejected" | "executing" | "executed" | "failed";

export interface ActionInput {
  kind: string;
  target: string;
  payload?: unknown;
  reason: string;
  /** Same key from the same role returns the same action. Defaults to a hash of the request. */
  idempotencyKey?: string;
}

export interface Action {
  id: string;
  role: string;
  kind: string;
  target: string;
  payload: unknown;
  reason: string;
  idempotencyKey: string;
  status: Status;
  createdAt: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
  result?: unknown;
  error?: string;
}

export class IdempotencyConflictError extends Error {}
export class NotFoundError extends Error {}

type AuditEvent =
  | { event: "requested"; action: Action }
  | { event: "denied"; action: Action }
  | { event: "approved"; id: string; by: string; auto: boolean }
  | { event: "rejected"; id: string; by: string; note?: string }
  | { event: "executed"; id: string; result: unknown }
  | { event: "failed"; id: string; error: string };

export interface GateOptions {
  policy: Policy;
  executors: ExecutorRegistry;
  /** JSONL audit log. State is rebuilt from it on start, so restarts keep pending items and keys. */
  auditFile?: string;
  now?: () => Date;
}

/**
 * The approval queue. Every state change is written to the audit log before
 * it takes effect in memory, and execution only starts from 'pending' (or from
 * a new auto-approved request), so one action can never run twice.
 */
export class ApprovalGate {
  private readonly actions = new Map<string, Action>();
  private readonly byKey = new Map<string, string>();
  private readonly now: () => Date;

  constructor(private readonly opts: GateOptions) {
    this.now = opts.now ?? (() => new Date());
    if (opts.auditFile) {
      mkdirSync(dirname(opts.auditFile), { recursive: true });
      this.replay(opts.auditFile);
    }
  }

  async request(role: string, input: ActionInput): Promise<Action> {
    const payload = input.payload ?? null;
    const idempotencyKey = input.idempotencyKey ?? contentKey(input.kind, input.target, payload);
    const scopedKey = `${role}\u0000${idempotencyKey}`;

    const existingId = this.byKey.get(scopedKey);
    if (existingId) {
      const existing = this.actions.get(existingId)!;
      if (existing.kind !== input.kind || existing.target !== input.target || !sameJson(existing.payload, payload)) {
        throw new IdempotencyConflictError(
          `idempotency key '${idempotencyKey}' was already used for a different request (${existing.id})`,
        );
      }
      return existing;
    }

    const action: Action = {
      id: randomUUID(),
      role,
      kind: input.kind,
      target: input.target,
      payload,
      reason: input.reason,
      idempotencyKey,
      status: "pending",
      createdAt: this.now().toISOString(),
    };

    const decision = decide(this.opts.policy, role, input.kind);
    let denial = decision.rule === "deny" ? decision.reason : undefined;
    if (!denial && !Object.hasOwn(this.opts.executors, input.kind)) {
      denial = `no executor is registered for kind '${input.kind}'`;
    }
    if (denial) {
      // Denials are audited but not bound to the key: a retry after a policy fix is a new request.
      action.status = "denied";
      action.error = denial;
      this.record({ event: "denied", action });
      this.actions.set(action.id, action);
      return action;
    }

    this.record({ event: "requested", action });
    this.actions.set(action.id, action);
    this.byKey.set(scopedKey, action.id);

    if (decision.rule === "auto") return this.run(action, "policy", true);
    return action;
  }

  get(id: string): Action | undefined {
    return this.actions.get(id);
  }

  list(filter: { status?: Status; role?: string } = {}): Action[] {
    return [...this.actions.values()].filter(
      (a) => (!filter.status || a.status === filter.status) && (!filter.role || a.role === filter.role),
    );
  }

  async approve(id: string, by: string): Promise<Action> {
    const action = this.mustGet(id);
    if (action.status !== "pending") return action; // double clicks and retries are no-ops
    return this.run(action, by, false);
  }

  reject(id: string, by: string, note?: string): Action {
    const action = this.mustGet(id);
    if (action.status !== "pending") return action;
    this.record({ event: "rejected", id, by, note });
    Object.assign(action, { status: "rejected", decidedBy: by, decidedAt: this.now().toISOString(), note });
    return action;
  }

  private async run(action: Action, by: string, auto: boolean): Promise<Action> {
    // Flip the status synchronously so a concurrent approve() sees 'executing' and returns.
    this.record({ event: "approved", id: action.id, by, auto });
    Object.assign(action, { status: "executing", decidedBy: by, decidedAt: this.now().toISOString() });
    try {
      const result = await this.opts.executors[action.kind].execute(action);
      this.record({ event: "executed", id: action.id, result });
      Object.assign(action, { status: "executed", result });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.record({ event: "failed", id: action.id, error });
      Object.assign(action, { status: "failed", error });
    }
    return action;
  }

  private mustGet(id: string): Action {
    const action = this.actions.get(id);
    if (!action) throw new NotFoundError(`no action with id '${id}'`);
    return action;
  }

  private record(e: AuditEvent): void {
    if (!this.opts.auditFile) return;
    appendFileSync(this.opts.auditFile, JSON.stringify({ at: this.now().toISOString(), ...e }) + "\n");
  }

  private replay(file: string): void {
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as AuditEvent & { at: string };
      switch (e.event) {
        case "requested":
          this.actions.set(e.action.id, { ...e.action });
          this.byKey.set(`${e.action.role}\u0000${e.action.idempotencyKey}`, e.action.id);
          break;
        case "denied":
          this.actions.set(e.action.id, { ...e.action });
          break;
        case "approved":
          Object.assign(this.actions.get(e.id)!, { status: "executing", decidedBy: e.by, decidedAt: e.at });
          break;
        case "rejected":
          Object.assign(this.actions.get(e.id)!, { status: "rejected", decidedBy: e.by, decidedAt: e.at, note: e.note });
          break;
        case "executed":
          Object.assign(this.actions.get(e.id)!, { status: "executed", result: e.result });
          break;
        case "failed":
          Object.assign(this.actions.get(e.id)!, { status: "failed", error: e.error });
          break;
      }
    }
    // An action that was executing when the process died may or may not have happened.
    // Never retry it automatically: mark it failed and leave it to a human.
    for (const a of this.actions.values()) {
      if (a.status === "executing") {
        const error = "interrupted during execution; check the target before retrying";
        this.record({ event: "failed", id: a.id, error });
        Object.assign(a, { status: "failed", error });
      }
    }
  }
}

function contentKey(kind: string, target: string, payload: unknown): string {
  return "auto:" + createHash("sha256").update(stableJson([kind, target, payload])).digest("hex").slice(0, 32);
}

function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/** JSON with sorted object keys, so {a,b} and {b,a} hash the same. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

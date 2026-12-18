import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Executor } from "../src/executors.js";
import { ApprovalGate, IdempotencyConflictError, type Action } from "../src/gate.js";
import { validatePolicy } from "../src/policy.js";

const policy = validatePolicy({
  roles: {
    assistant: {
      tools: ["request_action", "action_status", "list_pending"],
      kinds: { lookup: "auto", send_message: "approve", pay: "deny", deploy: "approve" },
    },
  },
});

class CountingExecutor implements Executor {
  calls: Action[] = [];
  constructor(private readonly delayMs = 0) {}
  async execute(action: Action) {
    this.calls.push(action);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return { ok: true };
  }
}

const msg = { kind: "send_message", target: "team-chat", payload: { text: "build is green" }, reason: "report status" };

describe("approval flow", () => {
  let send: CountingExecutor;
  let gate: ApprovalGate;
  beforeEach(() => {
    send = new CountingExecutor();
    gate = new ApprovalGate({ policy, executors: { send_message: send, lookup: new CountingExecutor() } });
  });

  it("holds approve-kinds as pending and runs them once approved", async () => {
    const a = await gate.request("assistant", msg);
    expect(a.status).toBe("pending");
    expect(send.calls).toHaveLength(0);
    expect(gate.list({ status: "pending" }).map((x) => x.id)).toEqual([a.id]);

    const done = await gate.approve(a.id, "alice");
    expect(done.status).toBe("executed");
    expect(done.decidedBy).toBe("alice");
    expect(send.calls).toHaveLength(1);
    expect(gate.list({ status: "pending" })).toHaveLength(0);
  });

  it("never runs a rejected action", async () => {
    const a = await gate.request("assistant", msg);
    const r = gate.reject(a.id, "alice", "wrong channel");
    expect(r.status).toBe("rejected");
    expect(r.note).toBe("wrong channel");
    expect((await gate.approve(a.id, "alice")).status).toBe("rejected");
    expect(send.calls).toHaveLength(0);
  });

  it("runs auto kinds at once", async () => {
    const a = await gate.request("assistant", { kind: "lookup", target: "docs", reason: "read" });
    expect(a.status).toBe("executed");
    expect(a.decidedBy).toBe("policy");
  });

  it("denies deny-kinds, unknown kinds, unknown roles and kinds with no executor", async () => {
    expect((await gate.request("assistant", { ...msg, kind: "pay" })).status).toBe("denied");
    expect((await gate.request("assistant", { ...msg, kind: "format_disk" })).status).toBe("denied");
    expect((await gate.request("stranger", msg)).status).toBe("denied");
    const noExec = await gate.request("assistant", { ...msg, kind: "deploy" });
    expect(noExec.status).toBe("denied");
    expect(noExec.error).toMatch(/no executor/);
  });

  it("records executor failures without retrying", async () => {
    const boom: Executor = { execute: async () => { throw new Error("smtp down"); } };
    const g = new ApprovalGate({ policy, executors: { send_message: boom } });
    const a = await g.request("assistant", msg);
    const r = await g.approve(a.id, "alice");
    expect(r.status).toBe("failed");
    expect(r.error).toBe("smtp down");
  });
});

describe("idempotency", () => {
  it("returns the same action for a retried request with the same key", async () => {
    const send = new CountingExecutor();
    const gate = new ApprovalGate({ policy, executors: { send_message: send } });
    const a = await gate.request("assistant", { ...msg, idempotencyKey: "k1" });
    const b = await gate.request("assistant", { ...msg, idempotencyKey: "k1" });
    expect(b.id).toBe(a.id);
    await gate.approve(a.id, "alice");
    const c = await gate.request("assistant", { ...msg, idempotencyKey: "k1" });
    expect(c.id).toBe(a.id);
    expect(c.status).toBe("executed");
    expect(send.calls).toHaveLength(1);
  });

  it("dedupes identical requests without a key, regardless of payload key order", async () => {
    const gate = new ApprovalGate({ policy, executors: { send_message: new CountingExecutor() } });
    const a = await gate.request("assistant", { ...msg, payload: { a: 1, b: 2 } });
    const b = await gate.request("assistant", { ...msg, payload: { b: 2, a: 1 } });
    expect(b.id).toBe(a.id);
  });

  it("refuses a reused key with a different payload", async () => {
    const gate = new ApprovalGate({ policy, executors: { send_message: new CountingExecutor() } });
    await gate.request("assistant", { ...msg, idempotencyKey: "k1" });
    await expect(
      gate.request("assistant", { ...msg, payload: { text: "something else" }, idempotencyKey: "k1" }),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it("executes once when approve is called concurrently", async () => {
    const send = new CountingExecutor(20);
    const gate = new ApprovalGate({ policy, executors: { send_message: send } });
    const a = await gate.request("assistant", msg);
    await Promise.all([gate.approve(a.id, "alice"), gate.approve(a.id, "bob"), gate.approve(a.id, "alice")]);
    expect(send.calls).toHaveLength(1);
    expect(gate.get(a.id)!.status).toBe("executed");
  });

  it("survives a restart: pending items and keys come back from the audit log", async () => {
    const auditFile = join(mkdtempSync(join(tmpdir(), "gate-")), "audit.jsonl");
    const send = new CountingExecutor();
    const first = new ApprovalGate({ policy, executors: { send_message: send }, auditFile });
    const a = await first.request("assistant", { ...msg, idempotencyKey: "k1" });

    const second = new ApprovalGate({ policy, executors: { send_message: send }, auditFile });
    expect(second.get(a.id)!.status).toBe("pending");
    expect((await second.request("assistant", { ...msg, idempotencyKey: "k1" })).id).toBe(a.id);
    await second.approve(a.id, "alice");

    const third = new ApprovalGate({ policy, executors: { send_message: send }, auditFile });
    expect(third.get(a.id)!.status).toBe("executed");
    expect((await third.request("assistant", { ...msg, idempotencyKey: "k1" })).status).toBe("executed");
    expect(send.calls).toHaveLength(1);

    const events = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).event);
    expect(events).toEqual(["requested", "approved", "executed"]);
  });

  it("does not re-run an action that was interrupted mid-execution", async () => {
    const auditFile = join(mkdtempSync(join(tmpdir(), "gate-")), "audit.jsonl");
    const hang: Executor = { execute: () => new Promise(() => {}) };
    const first = new ApprovalGate({ policy, executors: { send_message: hang }, auditFile });
    const a = await first.request("assistant", msg);
    void first.approve(a.id, "alice"); // never settles: simulates a crash mid-send

    const send = new CountingExecutor();
    const second = new ApprovalGate({ policy, executors: { send_message: send }, auditFile });
    expect(second.get(a.id)!.status).toBe("failed");
    expect((await second.approve(a.id, "alice")).status).toBe("failed");
    expect(send.calls).toHaveLength(0);
  });
});

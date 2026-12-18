// End-to-end demo with no external services: starts the gate in-process, connects
// an agent over Streamable HTTP, and plays the human through the page's API.
// Run: npm run demo
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ApprovalGate, createHttpServer, EchoExecutor, loadPolicy, OutboxExecutor } from "../src/index.js";

const dir = mkdtempSync(join(tmpdir(), "approval-gate-demo-"));
const policy = loadPolicy(new URL("./policy.yaml", import.meta.url).pathname);
const outbox = new OutboxExecutor(join(dir, "outbox.jsonl"));
const gate = new ApprovalGate({
  policy,
  executors: { lookup: new EchoExecutor(), send_message: outbox, deploy: outbox, pay: outbox },
  auditFile: join(dir, "audit.jsonl"),
});
const server = createHttpServer({ gate, policy, approverToken: "demo-token", serveMcp: true });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const agent = new Client({ name: "demo-agent", version: "0.0.0" });
await agent.connect(
  new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { "x-agent-role": "assistant" } } }),
);
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await agent.callTool({ name, arguments: args });
  return JSON.parse((r.content as { text: string }[])[0].text);
};
const say = (label: string, v: unknown) => console.log(`${label.padEnd(34)} ${typeof v === "string" ? v : JSON.stringify(v)}`);

const lookup = await call("request_action", { kind: "lookup", target: "release-notes", reason: "check what shipped" });
say("lookup (auto):", lookup.status);

const message = {
  kind: "send_message",
  target: "#releases",
  payload: { text: "v1.4.0 is out" },
  reason: "announce the release",
  idempotency_key: "announce-v1.4.0",
};
const first = await call("request_action", message);
say("send_message:", `${first.status} (${first.id.slice(0, 8)})`);
const retry = await call("request_action", message);
say("same request retried:", `${retry.status} (${retry.id.slice(0, 8)}), same id: ${retry.id === first.id}`);

const pay = await call("request_action", { kind: "pay", target: "vendor", payload: { eur: 50 }, reason: "invoice" });
say("pay:", `${pay.status}: ${pay.error}`);

say("pending for the human:", (await call("list_pending", {})).length);

const approve = (id: string) =>
  fetch(`${base}/api/actions/${id}/approve`, {
    method: "POST",
    headers: { authorization: "Bearer demo-token", "content-type": "application/json" },
    body: JSON.stringify({ by: "demo-human" }),
  });
await Promise.all([approve(first.id), approve(first.id)]); // a double click
say("after approval:", (await call("action_status", { id: first.id })).status);
await call("request_action", message);
say("retried after it ran:", (await call("action_status", { id: first.id })).status);

const sent = readFileSync(join(dir, "outbox.jsonl"), "utf8").trim().split("\n");
say("lines in outbox:", sent.length);
say("audit events:", readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).event).join(", "));

await agent.close();
server.close();

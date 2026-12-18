import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/executors.js";
import { ApprovalGate } from "../src/gate.js";
import { createHttpServer } from "../src/http.js";
import { validatePolicy } from "../src/policy.js";

const policy = validatePolicy({
  roles: {
    assistant: { tools: ["request_action", "action_status", "list_pending"], kinds: { send_message: "approve" } },
    observer: { tools: ["list_pending"] },
  },
});
const sent: unknown[] = [];
const executor: Executor = { execute: async (a) => (sent.push(a.payload), { ok: true }) };
const gate = new ApprovalGate({ policy, executors: { send_message: executor } });
const server = createHttpServer({ gate, policy, approverToken: "test-token", serveMcp: true });
let base = "";

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function connect(role: string) {
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { "x-agent-role": role } } }),
  );
  return client;
}

const parse = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);

describe("MCP over Streamable HTTP", () => {
  it("lists the three tools", async () => {
    const client = await connect("assistant");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["action_status", "list_pending", "request_action"]);
    await client.close();
  });

  it("runs request, approve from the page API, then status", async () => {
    const client = await connect("assistant");
    const req = await client.callTool({
      name: "request_action",
      arguments: { kind: "send_message", target: "team-chat", payload: { text: "hi" }, reason: "test", idempotency_key: "h1" },
    });
    const { id, status } = parse(req);
    expect(status).toBe("pending");
    expect(sent).toHaveLength(0);

    const unauth = await fetch(`${base}/api/actions/${id}/approve`, { method: "POST" });
    expect(unauth.status).toBe(401);

    const ok = await fetch(`${base}/api/actions/${id}/approve`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ by: "alice" }),
    });
    expect(ok.status).toBe(200);

    const after = parse(await client.callTool({ name: "action_status", arguments: { id } }));
    expect(after.status).toBe("executed");
    expect(sent).toEqual([{ text: "hi" }]);
    await client.close();
  });

  it("refuses tools the role may not call", async () => {
    const client = await connect("observer");
    const r = await client.callTool({
      name: "request_action",
      arguments: { kind: "send_message", target: "x", reason: "y" },
    });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0].text).toMatch(/not allowed to call 'request_action'/);
    await client.close();
  });

  it("rejects an MCP request with no role", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });
});

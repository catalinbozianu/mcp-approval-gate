#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EchoExecutor, OutboxExecutor, type ExecutorRegistry } from "./executors.js";
import { ApprovalGate } from "./gate.js";
import { createHttpServer } from "./http.js";
import { buildMcpServer } from "./mcp.js";
import { loadPolicy } from "./policy.js";

const { values: args } = parseArgs({
  options: {
    policy: { type: "string" },
    port: { type: "string", default: "8790" },
    host: { type: "string", default: "127.0.0.1" },
    "data-dir": { type: "string", default: "data" },
    stdio: { type: "boolean", default: false },
    role: { type: "string" },
  },
});

// Logs go to stderr: in stdio mode stdout belongs to the MCP protocol.
const log = (...m: unknown[]) => console.error("[approval-gate]", ...m);

if (!args.policy) {
  log("usage: mcp-approval-gate --policy policy.yaml [--port 8790] [--data-dir data] [--stdio --role <role>]");
  process.exit(2);
}
if (args.stdio && !args.role) {
  log("--stdio needs --role: the role is fixed for the whole stdio session");
  process.exit(2);
}

const policy = loadPolicy(resolve(args.policy));
const dataDir = resolve(args["data-dir"]);
const outbox = new OutboxExecutor(join(dataDir, "outbox.jsonl"));

// Demo wiring. Replace these with real clients; a kind with no executor is always denied.
const executors: ExecutorRegistry = {
  lookup: new EchoExecutor(),
  send_message: outbox,
  deploy: outbox,
  pay: outbox,
};

const gate = new ApprovalGate({ policy, executors, auditFile: join(dataDir, "audit.jsonl") });
const approverToken = process.env.APPROVER_TOKEN || randomBytes(18).toString("base64url");

const http = createHttpServer({ gate, policy, approverToken, serveMcp: !args.stdio });
http.listen(Number(args.port), args.host, () => {
  const base = `http://${args.host}:${args.port}`;
  log(`approval page: ${base}/#token=${approverToken}`);
  if (!args.stdio) log(`MCP endpoint:  ${base}/mcp  (send X-Agent-Role)`);
});

if (args.stdio) {
  await buildMcpServer(gate, policy, args.role!).connect(new StdioServerTransport());
  log(`stdio session started as role '${args.role}'`);
  // The approval page keeps the process alive; stop with the agent that started us.
  process.stdin.on("end", () => process.exit(0));
}

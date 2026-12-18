import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { NotFoundError, type ApprovalGate } from "./gate.js";
import { buildMcpServer } from "./mcp.js";
import type { Policy } from "./policy.js";

export interface HttpOptions {
  gate: ApprovalGate;
  policy: Policy;
  /** Secret the approval page sends back. Agents never see it. */
  approverToken: string;
  /** Serve MCP on /mcp. Off in stdio mode, where only the approval page is needed. */
  serveMcp: boolean;
}

const PAGE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const MAX_BODY = 1_000_000;

export function createHttpServer(opts: HttpOptions): Server {
  return createServer((req, res) => {
    handle(opts, req, res).catch((err) => {
      if (err instanceof BadRequest) return json(res, 400, { error: err.message });
      console.error("[http]", err);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    });
  });
}

async function handle(opts: HttpOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/mcp" && opts.serveMcp) {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed (stateless server, POST only)" });
    const role = header(req, "x-agent-role");
    if (!role) return json(res, 401, { error: "missing X-Agent-Role header" });
    const body = await readJson(req);
    // Stateless: a fresh server and transport per request, so nothing leaks between agents.
    const server = buildMcpServer(opts.gate, opts.policy, role);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(PAGE);
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    if (!authorized(req, opts.approverToken)) return json(res, 401, { error: "bad or missing approver token" });

    if (req.method === "GET" && url.pathname === "/api/actions") {
      const actions = opts.gate.list().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { actions: actions.slice(0, 100) });
    }

    const m = /^\/api\/actions\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
    if (req.method === "POST" && m) {
      const [, id, verb] = m;
      const body = ((await readJson(req)) ?? {}) as { by?: string; note?: string };
      const by = typeof body.by === "string" && body.by ? body.by.slice(0, 80) : "approver";
      try {
        const action =
          verb === "approve" ? await opts.gate.approve(id, by) : opts.gate.reject(id, by, body.note?.slice(0, 500));
        return json(res, 200, { action });
      } catch (err) {
        if (err instanceof NotFoundError) return json(res, 404, { error: err.message });
        throw err;
      }
    }
  }

  json(res, 404, { error: "not found" });
}

function authorized(req: IncomingMessage, token: string): boolean {
  const got = header(req, "authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest("request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("body is not valid JSON");
  }
}

class BadRequest extends Error {}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { IdempotencyConflictError, type Action, type ApprovalGate } from "./gate.js";
import { canCallTool, type Policy } from "./policy.js";

/**
 * Builds the MCP server an agent talks to. The role is fixed per connection:
 * from --role in stdio mode, from the X-Agent-Role header over HTTP.
 */
export function buildMcpServer(gate: ApprovalGate, policy: Policy, role: string): McpServer {
  const server = new McpServer({ name: "mcp-approval-gate", version: "0.1.0" });

  const guarded =
    <A>(tool: string, fn: (args: A) => Promise<CallToolResult> | CallToolResult) =>
    async (args: A): Promise<CallToolResult> => {
      if (!canCallTool(policy, role, tool)) {
        return fail(`role '${role}' is not allowed to call '${tool}'`);
      }
      try {
        return await fn(args);
      } catch (err) {
        if (err instanceof IdempotencyConflictError) return fail(err.message);
        throw err;
      }
    };

  server.registerTool(
    "request_action",
    {
      title: "Request an action",
      description:
        "Propose an action with side effects (send, deploy, pay, ...). Read-only kinds may run at once; " +
        "others wait for a human. Returns the action id and its status. Reuse the same idempotency_key " +
        "when retrying, so the action never runs twice.",
      inputSchema: {
        kind: z.string().min(1).describe("Action kind, e.g. send_email, deploy, pay"),
        target: z.string().min(1).describe("Who or what the action affects"),
        payload: z.unknown().optional().describe("Kind-specific data the executor needs"),
        reason: z.string().min(1).describe("Why the agent wants this, shown to the approver"),
        idempotency_key: z.string().min(1).max(200).optional(),
      },
    },
    guarded("request_action", async (a: {
      kind: string;
      target: string;
      payload?: unknown;
      reason: string;
      idempotency_key?: string;
    }) => {
      const action = await gate.request(role, {
        kind: a.kind,
        target: a.target,
        payload: a.payload,
        reason: a.reason,
        idempotencyKey: a.idempotency_key,
      });
      return ok(view(action), action.status === "denied");
    }),
  );

  server.registerTool(
    "action_status",
    {
      title: "Action status",
      description: "Current status of an action this role requested: pending, executed, rejected, denied or failed.",
      inputSchema: { id: z.string().min(1) },
    },
    guarded("action_status", ({ id }: { id: string }) => {
      const action = gate.get(id);
      if (!action || action.role !== role) return fail(`no action with id '${id}'`);
      return ok(view(action));
    }),
  );

  server.registerTool(
    "list_pending",
    {
      title: "List pending actions",
      description: "Actions from this role that are still waiting for a human decision.",
      inputSchema: {},
    },
    guarded("list_pending", () => ok(gate.list({ status: "pending", role }).map(view))),
  );

  return server;
}

/** What the agent sees. The approver's identity stays out of it. */
function view(a: Action) {
  return {
    id: a.id,
    kind: a.kind,
    target: a.target,
    status: a.status,
    idempotency_key: a.idempotencyKey,
    created_at: a.createdAt,
    ...(a.note ? { note: a.note } : {}),
    ...(a.result !== undefined ? { result: a.result } : {}),
    ...(a.error ? { error: a.error } : {}),
  };
}

function ok(data: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

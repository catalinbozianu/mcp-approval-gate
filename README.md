# mcp-approval-gate

An MCP server that lets AI agents propose actions with side effects (send a message, deploy, pay) without letting them perform those actions on their own. The agent calls `request_action`, the request waits in a queue, and a person approves or rejects it on a small local web page. Read-only kinds can run at once. Everything is decided by a role policy that refuses anything it does not explicitly allow, every state change goes to an append-only audit log, and idempotency keys make sure a retried request never runs twice.

I use this pattern with a group of coding and ops agents that work on their own most of the day. They can read and draft whatever they need, but nothing leaves the machine until I tap approve. This repo is a small, self-contained version of that gate.

## Quickstart

Node 20 or newer.

```sh
npm install
npm run demo          # full flow in one process, no setup
npm test
```

To run it as a server:

```sh
npm run build
node dist/cli.js --policy examples/policy.yaml
# [approval-gate] approval page: http://127.0.0.1:8790/#token=...
# [approval-gate] MCP endpoint:  http://127.0.0.1:8790/mcp  (send X-Agent-Role)
```

Open the approval page link in a browser. Point an MCP client at `/mcp` with an `X-Agent-Role` header, for example in Claude Code:

```sh
claude mcp add --transport http approvals http://127.0.0.1:8790/mcp --header "X-Agent-Role: assistant"
```

Or run it over stdio, with the role fixed for the session (the approval page is still served on `--port`):

```sh
claude mcp add approvals -- node /path/to/dist/cli.js --policy /path/to/policy.yaml --stdio --role assistant
```

Set `APPROVER_TOKEN` to keep the page link stable across restarts; otherwise a random token is printed at startup.

## Example

The demo (`examples/demo.ts`) connects an agent over Streamable HTTP and plays the human through the page's API:

```
lookup (auto):                     executed
send_message:                      pending (327e8202)
same request retried:              pending (327e8202), same id: true
pay:                               denied: kind 'pay' is denied for role 'assistant'
pending for the human:             1
after approval:                    executed
retried after it ran:              executed
lines in outbox:                   1
audit events:                      requested, approved, executed, requested, denied, approved, executed
```

The approval was sent twice (a double click) and the agent retried after it ran; the outbox still has one line.

## Tools

- `request_action {kind, target, payload?, reason, idempotency_key?}` returns `{id, status, ...}`. Status is `executed` for auto kinds, `pending` for kinds that need approval, `denied` otherwise.
- `action_status {id}` returns the current status, plus the executor's result or error.
- `list_pending {}` lists this role's actions still waiting for a decision.

An agent only sees actions requested under its own role.

## Policy

```yaml
roles:
  assistant:
    tools: [request_action, action_status, list_pending]
    kinds:
      lookup: auto          # run at once, still audited
      send_message: approve # wait for a human
      pay: deny             # known, but never for this role
  observer:
    tools: [action_status, list_pending]
```

YAML or JSON. The rules are fail-closed:

- a role that is not in the file is denied;
- a tool not listed under the role is refused;
- a kind not listed under the role is denied, and so is a kind with no executor registered;
- a malformed file (unknown key, unknown rule, wrong type) stops the server at startup.

## Executors

An executor is one async function per kind:

```ts
import type { Executor } from "mcp-approval-gate";

const slack: Executor = {
  async execute(action) {
    // action.payload, action.target, action.idempotencyKey
    return await postToChat(action.target, action.payload);
  },
};
```

The demo wires `lookup` to an echo executor and `send_message`, `deploy` and `pay` to `OutboxExecutor`, which appends to `data/outbox.jsonl` and sends nothing. Replace them in `src/cli.ts`, or use `ApprovalGate` and `createHttpServer` from your own entry point.

## Design notes

- **The audit log is the state.** `data/audit.jsonl` gets one line per event (`requested`, `approved`, `rejected`, `executed`, `failed`, `denied`), written before the change is applied in memory. On startup the gate replays it, so pending items and idempotency keys survive a restart.
- **At most once, not exactly once.** An action only starts from `pending`, and the status flips to `executing` before the executor is awaited, so concurrent approvals are no-ops. If the process dies mid-execution, the action comes back as `failed` with a note to check the target. It is never re-run automatically: a duplicate payment is worse than a missing one.
- **Idempotency keys are scoped per role.** If the agent sends no key, the key is a hash of kind, target and payload (with sorted object keys), so a blind retry of the same request still dedupes. Reusing a key with a different payload is an error, not a silent overwrite.
- **Denials are audited but not bound to the key**, so a retry after a policy change is treated as a new request.
- **Stateless HTTP.** Each `/mcp` request gets its own server and transport with the role baked in. There is no session to hijack, and multiple agents can share one process.
- **The approver token never reaches agents.** It lives in the page URL fragment, which browsers do not send to the server, and goes out only as a bearer header from the page's own script.

## Limits

- `X-Agent-Role` is trusted as given. That is fine on localhost with agents you run yourself; anything wider needs real authentication (per-agent tokens mapped to roles) in front of it.
- One approver, one token. No per-approver identities, no "two approvals for payments".
- State is in memory plus a JSONL file, for one process. Several instances would need a shared store with a compare-and-set on status.
- No expiry: a pending action waits until someone decides.
- The page polls every 3 seconds. Push notifications to a phone are left to you (the page is plain HTML and easy to wrap).

## License

MIT

import { describe, expect, it } from "vitest";
import { canCallTool, decide, PolicyError, validatePolicy } from "../src/policy.js";

const policy = validatePolicy({
  roles: {
    assistant: {
      tools: ["request_action", "action_status"],
      kinds: { lookup: "auto", send_message: "approve", pay: "deny" },
    },
    observer: { tools: ["action_status"] },
  },
});

describe("policy is fail-closed", () => {
  it("applies the listed rule per kind", () => {
    expect(decide(policy, "assistant", "lookup")).toEqual({ rule: "auto" });
    expect(decide(policy, "assistant", "send_message")).toEqual({ rule: "approve" });
    expect(decide(policy, "assistant", "pay").rule).toBe("deny");
  });

  it("denies an unknown role", () => {
    expect(decide(policy, "intruder", "lookup")).toEqual({ rule: "deny", reason: "unknown role 'intruder'" });
    expect(canCallTool(policy, "intruder", "request_action")).toBe(false);
  });

  it("denies a kind the role does not list", () => {
    expect(decide(policy, "assistant", "deploy").rule).toBe("deny");
    expect(decide(policy, "observer", "lookup").rule).toBe("deny");
  });

  it("refuses tools the role does not list, including unknown tools", () => {
    expect(canCallTool(policy, "assistant", "request_action")).toBe(true);
    expect(canCallTool(policy, "observer", "request_action")).toBe(false);
    expect(canCallTool(policy, "assistant", "delete_everything")).toBe(false);
  });

  it("is not fooled by prototype keys", () => {
    expect(decide(policy, "constructor", "lookup").rule).toBe("deny");
    expect(decide(policy, "assistant", "toString").rule).toBe("deny");
    expect(canCallTool(policy, "__proto__", "action_status")).toBe(false);
  });

  it("rejects malformed policy files instead of guessing", () => {
    expect(() => validatePolicy({})).toThrow(PolicyError);
    expect(() => validatePolicy({ roles: { a: { kinds: { send: "maybe" } } } })).toThrow(/rule must be one of/);
    expect(() => validatePolicy({ roles: { a: { tools: "request_action" } } })).toThrow(/list of tool names/);
    expect(() => validatePolicy({ roles: { a: { tool: ["request_action"] } } })).toThrow(/unknown keys: tool/);
  });
});

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";

/** What happens to a request of a given kind for a given role. */
export type Rule = "auto" | "approve" | "deny";

export interface RolePolicy {
  /** MCP tools this role may call. Anything not listed is refused. */
  tools: string[];
  /** Action kinds this role may propose, and how each is handled. */
  kinds: Record<string, Rule>;
}

export interface Policy {
  roles: Record<string, RolePolicy>;
}

export type Decision =
  | { rule: "auto" | "approve" }
  | { rule: "deny"; reason: string };

const RULES: readonly Rule[] = ["auto", "approve", "deny"];

export class PolicyError extends Error {}

/**
 * Validates a parsed policy document. Anything unexpected throws, so a typo in
 * the file stops the server at startup instead of silently widening access.
 */
export function validatePolicy(doc: unknown): Policy {
  if (!isObject(doc) || !isObject(doc.roles)) {
    throw new PolicyError("policy must have a 'roles' map");
  }
  const roles: Record<string, RolePolicy> = {};
  for (const [name, raw] of Object.entries(doc.roles)) {
    if (!isObject(raw)) throw new PolicyError(`role '${name}' must be a map`);
    const extra = Object.keys(raw).filter((k) => k !== "tools" && k !== "kinds");
    if (extra.length) throw new PolicyError(`role '${name}' has unknown keys: ${extra.join(", ")}`);

    const tools = raw.tools ?? [];
    if (!Array.isArray(tools) || !tools.every((t) => typeof t === "string")) {
      throw new PolicyError(`role '${name}': 'tools' must be a list of tool names`);
    }
    const kinds = raw.kinds ?? {};
    if (!isObject(kinds)) throw new PolicyError(`role '${name}': 'kinds' must be a map`);
    for (const [kind, rule] of Object.entries(kinds)) {
      if (!RULES.includes(rule as Rule)) {
        throw new PolicyError(`role '${name}', kind '${kind}': rule must be one of ${RULES.join(", ")}`);
      }
    }
    roles[name] = { tools: [...tools], kinds: kinds as Record<string, Rule> };
  }
  return { roles };
}

export function loadPolicy(path: string): Policy {
  const text = readFileSync(path, "utf8");
  const ext = extname(path).toLowerCase();
  const doc = ext === ".json" ? JSON.parse(text) : parseYaml(text);
  return validatePolicy(doc);
}

/** Fail-closed: an unknown role, or a tool not listed for the role, is refused. */
export function canCallTool(policy: Policy, role: string, tool: string): boolean {
  const r = Object.hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
  return r !== undefined && r.tools.includes(tool);
}

/** Fail-closed: an unknown role or an unlisted kind is denied. */
export function decide(policy: Policy, role: string, kind: string): Decision {
  const r = Object.hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
  if (!r) return { rule: "deny", reason: `unknown role '${role}'` };
  const rule = Object.hasOwn(r.kinds, kind) ? r.kinds[kind] : undefined;
  if (!rule) return { rule: "deny", reason: `kind '${kind}' is not allowed for role '${role}'` };
  if (rule === "deny") return { rule: "deny", reason: `kind '${kind}' is denied for role '${role}'` };
  return { rule };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

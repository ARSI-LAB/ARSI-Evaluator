import { parse } from "smol-toml";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import type { SkillSnapshot } from "./resources.js";

export const codexSettings = [
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "model_context_window",
  "model_auto_compact_token_limit",
  "personality",
  "developer_instructions",
  "project_doc_max_bytes",
  "project_doc_fallback_filenames",
  "compact_prompt",
];
export const agentSettings = ["max_threads", "max_depth", "max_concurrent_threads_per_session"];
export const serverSettings = ["enabled", "enabled_tools", "disabled_tools"];
export const pluginId = /^[a-zA-Z0-9][\w.-]{0,95}@[a-zA-Z0-9][\w.-]{0,95}$/u;

export function codexTable(config: Record<string, unknown>, name: string) {
  return config[name] === undefined ? {} : expectRecord(config[name], name);
}

// These tables can only narrow or select resources already present in the snapshot.
export function validateCodexTables(config: Record<string, unknown>) {
  const agents = codexTable(config, "agents");
  rejectUnknown(agents, agentSettings, "agents");
  if ("max_threads" in agents && "max_concurrent_threads_per_session" in agents)
    throw new TypeError("Conflicting Codex thread limits");
  for (const [key, value] of Object.entries(agents)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 64)
      throw new TypeError("Expected Codex agent limit from 1 to 64: " + key);
  }
  const names = new Set<string>();
  for (const [id, entry] of Object.entries(codexTable(config, "plugins"))) {
    const plugin = expectRecord(entry, "plugin state");
    rejectUnknown(plugin, ["enabled"], "plugin state");
    const name = id.split("@")[0]!.toLowerCase();
    if (!pluginId.test(id) || names.has(name) || typeof plugin.enabled !== "boolean")
      throw new TypeError("Invalid or ambiguous Codex plugin state");
    names.add(name);
  }
  for (const [name, value] of Object.entries(codexTable(config, "mcp_servers"))) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name)) throw new TypeError("Invalid MCP name");
    const server = expectRecord(value, "MCP settings");
    rejectUnknown(server, serverSettings, "MCP settings");
    for (const [key, item] of Object.entries(server)) {
      if (
        key === "enabled"
          ? typeof item !== "boolean"
          : !Array.isArray(item) || item.some((s) => typeof s !== "string" || !/^[\w.-]+$/u.test(s))
      )
        throw new TypeError("Invalid MCP tool selection");
    }
  }
}

export function validateCodexBindings(snapshot: SkillSnapshot, policy: Record<string, unknown>) {
  const config = snapshot.native ?? {};
  const files = snapshot.extra ?? [];
  for (const id of Object.keys(codexTable(config, "plugins"))) {
    if (!files.some((f) => f.path.startsWith("plugins/" + id.split("@")[0] + "/")))
      throw new TypeError("Plugin setting requires a captured plugin");
  }
  for (const name of Object.keys(codexTable(config, "mcp_servers"))) {
    if (!snapshot.servers?.some((s) => s.name === name)) throw new TypeError("Missing selected MCP server");
  }
  if (
    (policy.subagent === "disabled" || policy.tools === "none") &&
    (config.agents || files.some((f) => f.path.startsWith("subagents/")))
  )
    throw new TypeError("Subagent configuration conflicts with disabled delegation");
}

export function validateCodexAgent(path: string, data: string) {
  const agent = parse(Buffer.from(data, "base64").toString("utf8"));
  rejectUnknown(
    agent,
    ["name", "description", "model", "developer_instructions", "model_reasoning_effort", "features"],
    "Codex agent",
  );
  const name = expectNonEmptyString(agent.name, "Codex agent name");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name) || path !== name + "/agent.toml")
    throw new TypeError("Expected subagents/<name>/agent.toml");
  for (const key of ["description", "developer_instructions", "model", "model_reasoning_effort"])
    if (key === "description" || key === "developer_instructions" || key in agent)
      expectNonEmptyString(agent[key], "Codex agent " + key);
  const features = codexTable(agent, "features");
  rejectUnknown(
    features,
    ["shell_tool", "apps", "plugins", "memories", "request_permissions_tool"],
    "Codex agent features",
  );
  if (Object.values(features).some((v) => v !== false))
    throw new TypeError("Subagent features can only be disabled");
}

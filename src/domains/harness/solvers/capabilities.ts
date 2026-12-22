import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { SOLVER_TOOL_FIELDS, parseSolverToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import { supportsHermesPolicy } from "../../../runtimes/hermes/tool-policy.js";
import type { PublicTask } from "../contracts/task.js";

import codex from "./extensions/codex.js";
import claudecode from "./extensions/claudecode.js";
import codebuddy from "./extensions/codebuddy.js";
import qwencode from "./extensions/qwencode.js";
import kimicode from "./extensions/kimicode.js";
import minimaxcode from "./extensions/minimaxcode.js";
import opencode from "./extensions/opencode.js";
import trae from "./extensions/trae.js";
import zcode from "./extensions/zcode.js";
import custom from "./extensions/custom.js";
import simpleagent from "./extensions/simpleagent.js";
import dsh from "./extensions/dsh.js";
import pi from "./extensions/pi.js";
import hermes from "./extensions/hermes.js";
import jiuwenswarm from "./extensions/jiuwenswarm.js";
import deepagents from "./extensions/deepagents.js";
import dify from "./extensions/dify.js";
import choice_logprobs from "./extensions/choice-logprobs.js";
import { describe, type ExtensionProfile } from "./extensions/profile.js";

const profiles = [
  codex,
  claudecode,
  codebuddy,
  qwencode,
  kimicode,
  minimaxcode,
  opencode,
  trae,
  zcode,
  custom,
  simpleagent,
  dsh,
  pi,
  hermes,
  jiuwenswarm,
  deepagents,
  dify,
  choice_logprobs,
] as const;
export const solverNames = profiles.map((profile) => profile.name);
// The same Solver declaration drives public inspection and resource resolution.
export function inspectResources(
  root: string, name: string, expected?: string,
  visitFile?: import("../../../runtimes/shared/resource-tree.mjs").VisitResource,
) {
  const { inspect } = solverProfile(name);
  if (!inspect) throw new TypeError("No native resource tree for " + name);
  return inspect(root, expected, visitFile);
}
export function solverProfile(name: string): ExtensionProfile {
  const profile = profiles.find(p => p.name === name);
  if (!profile) throw new TypeError("Unknown built-in solver " + name);
  return profile;
}
export function solverCapabilities(name: string) {
  return describe(solverProfile(name));
}

/** Map a declaration or canonical resource ID to its portable snapshot location. */
export function resourceLocation(solver: string, id: string) {
  const profile = solverProfile(solver);
  const [role, name, ...extra] = id.split("/");
  if (!role || !name || extra.length || name === "." || name === ".." || /[\\\0]/u.test(name))
    throw new TypeError("Invalid resource ID " + id);
  const group = profile.aliases?.[role] ?? role;
  const key = group + "/" + name;
  const path = group === "instructions" ? (profile.instructionPrefix ?? "instructions/") + name
    : group === "mcpServers" ? "mcp/" + name + ".json" : key;
  return { id: key, path, directory: group !== "instructions" && group !== "mcpServers" };
}

export function normalizeCapabilities(name: string, config: Record<string, unknown>) {
  if (config.capabilities === undefined) return;
  const request = expectRecord(config.capabilities, "capabilities");
  const supported = solverCapabilities(name);
  rejectUnknown(request, supported.controls, name + ".capabilities");

  for (const [key, value] of Object.entries(request)) {
    const field = key === "shell" ? "shellTool" : key;
    if (config[field] !== undefined) throw new TypeError("Duplicate capability " + field);
    if (key === "shell" && !["default", "enabled", "disabled"].includes(String(value)))
      throw new TypeError("Unsupported shell mode");
    if (key === "tools" && typeof value === "object") {
      if (!supported.namedTools) throw new TypeError(name + " does not support named tool filtering");
      const rules = expectRecord(value, "tools");
      rejectUnknown(rules, ["allow", "deny"], "tools");
      if (!Object.keys(rules).length || config.toolRules !== undefined)
        throw new TypeError("Missing or repeated named tools");
      config.toolRules = rules;
    } else {
      config[field] = value;
    }
  }
  delete config.capabilities;
  const parsed = parseSolverToolPolicy(
    Object.fromEntries(SOLVER_TOOL_FIELDS.filter((k) => config[k] !== undefined).map((k) => [k, config[k]])),
    name,
  );
  if (name === "hermes" && !supportsHermesPolicy(parsed))
    throw new TypeError("Hermes cannot enforce this tool policy");
}

export type Servers = NonNullable<PublicTask["mcpServers"]>;
type StdioServer = { name: string; transport: "stdio"; command: string; args: string[] };
export type ResourceServers = (Servers[number] | StdioServer)[];
export function mergeServers(a: Servers | undefined, b: Servers | undefined): Servers;
export function mergeServers(a?: Servers, b?: ResourceServers): ResourceServers;
export function mergeServers(a: Servers = [], b: ResourceServers = []): ResourceServers {
  const all = [...a, ...b];
  if (new Set(all.map((s) => s.name.toLowerCase())).size !== all.length)
    throw new TypeError("Duplicate MCP server name");
  return all;
}
export function parseServers(value: unknown, name?: string): Servers {
  const servers = parseResourceServers(value, name);
  return servers.map((server) => {
    if (server.transport === "stdio") throw new TypeError("This solver requires an HTTP MCP server");
    return server;
  });
}
export function parseResourceServers(value: unknown, name?: string): ResourceServers {
  if (!Array.isArray(value) || !value.length) throw new TypeError("Expected an MCP server list");
  const allowed = name ? solverCapabilities(name).mcpTransports : ["http", "sse", "stdio"];
  return mergeServers(
    [],
    value.map((raw): ResourceServers[number] => {
      const server = expectRecord(raw, "mcpServer");
      rejectUnknown(
        server,
        server.transport === "stdio"
          ? ["name", "transport", "command", "args"]
          : ["name", "transport", "url"],
        "mcpServer",
      );
      const { name: id, url } = server;
      const transport = server.transport === "streamable-http" ? "http" : server.transport;
      if (
        typeof id !== "string" ||
        !/^([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/u.test(id) ||
        Object.hasOwn(Object.prototype, id)
      )
        throw new TypeError("Invalid MCP name");
      if (transport === "stdio" && allowed.includes("stdio")) {
        const { command, args = [] } = server;
        if (
          typeof command !== "string" ||
          !command.trim() ||
          /[\0\r\n]/u.test(command) ||
          !Array.isArray(args) ||
          args.some((arg) => typeof arg !== "string" || /[\0\r\n]/u.test(arg))
        )
          throw new TypeError("Expected an MCP executable and literal arguments");
        return { name: id, transport, command, args };
      }
      if ((transport !== "http" && transport !== "sse") || !allowed.includes(transport))
        throw new TypeError("Unsupported MCP transport for " + name);
      const parsed = typeof url === "string" ? URL.parse(url) : null;
      if (
        typeof url !== "string" ||
        !parsed ||
        !["http:", "https:"].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        url.includes("$")
      )
        throw new TypeError("Expected credential-free HTTP(S) MCP URL without query or fragment");
      return { name: id, transport, url };
    }),
  );
}

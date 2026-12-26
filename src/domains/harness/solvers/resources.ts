import { observeConfigured } from "../../../runtimes/shared/resource-observations.js";
import { validatePlugins } from "./plugin-resources.js";
import { validateCodexAgent, validateCodexBindings } from "./codex-config.js";
import { boundResourcePath, stageRuntimeResources } from "./runtime-resources.js";
import { collectFiles, parseNative, type ResourceFile } from "./resource-files.js";
import {
  solverNames,
  resourceLocation,
  solverProfile,
  parseResourceServers,
  solverCapabilities,
  type ResourceServers,
} from "./capabilities.js";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import type { SolverRuntimeBinding, SolverRuntimeInput } from "../../../core/contracts/config-transport.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";

export type SkillSnapshot = {
  digest: string;
  skills: { name: string; text: string; files?: ResourceFile[] }[];
  extra?: ResourceFile[];
  servers?: ResourceServers;
  native?: Record<string, unknown>;
};
export function validateSnapshot(
  snapshot: SkillSnapshot | undefined,
  name: string,
  policy: Record<string, unknown> = {},
) {
  if (!snapshot) return;
  const caps = solverCapabilities(name);
  if (snapshot.skills.length && policy.skills === "disabled")
    throw new TypeError("Skill resources conflict with skills: disabled");
  if (snapshot.servers) {
    parseResourceServers(snapshot.servers, name);
    if (policy.mcp === "disabled") throw new TypeError("MCP resources conflict with mcp: disabled");
  }
  validatePlugins(snapshot.extra ?? [], name, policy);
  if (name === "codex") validateCodexBindings(snapshot, policy);
  for (const file of snapshot.extra ?? []) {
    if (file.path.startsWith("subagents/")) {
      if (!caps.resources.includes("subagents") || policy.subagent === "disabled" || policy.tools === "none")
        throw new TypeError("Unsupported subagent for " + name);
      if (name === "codex" || caps.agentFormat === "toml") validateCodexAgent(file.path.slice(10), file.data);
      else {
        const match = /^subagents\/([a-zA-Z0-9][\w-]{0,63})\/agent\.md$/u.exec(file.path);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.data, "base64"));
        if (!match || !text.trim() || text.includes("\0"))
          throw new TypeError("Expected subagents/<name>/agent.md");
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
        if (header) {
          const meta = expectRecord(parse(header[1]!, { maxAliasCount: 0 }), "subagent");
          if (
            Object.keys(meta).some((k) =>
              /^(?:hooks|mcpServers|permissionMode|permissions|env|command)$/iu.test(k),
            )
          )
            throw new TypeError("Unsupported agent control");
          if (meta.name !== undefined && meta.name !== match[1])
            throw new TypeError("Subagent name mismatch");
        }
      }
    }
    if (file.path.startsWith("instructions/") && !caps.instructions?.includes(file.path.slice(13)))
      throw new TypeError("Unsupported instructions for " + name);
    if (file.path.startsWith("native/") && file.path !== caps.nativeConfig)
      throw new TypeError("Unsupported nativeConfig for " + name);
  }
  return snapshot;
}
export function snapshotFiles(snapshot: SkillSnapshot) {
  return [
    ...snapshot.skills.flatMap((skill) => [
      {
        path: "skills/" + skill.name + "/SKILL.md",
        data: Buffer.from(skill.text).toString("base64"),
        executable: false,
      },
      ...(skill.files ?? []).map((f) => ({ ...f, path: "skills/" + skill.name + "/" + f.path })),
    ]),
    ...(snapshot.extra ?? []),
  ];
}

type ResourceRole = { role: string; pattern: string; format: string; standalone?: boolean };
const skill: ResourceRole = { role: "skill", pattern: "skills/*/SKILL.md", format: "markdown" };
const standaloneSkill = { ...skill, standalone: true };
export function observeSnapshot(context: import("../../../core/contracts/component.js").AttemptContext, snapshot?: SkillSnapshot): void {
  if (!snapshot || !context.observeRuntime) return;
  for (const { name } of snapshot.skills) observeConfigured(context, "skill", name, snapshot.digest);
  for (const { name } of snapshot.servers ?? []) observeConfigured(context, "mcp", name, snapshot.digest);
  const seen = new Set<string>();
  for (const { path } of snapshot.extra ?? []) {
    const [group, name] = path.split("/");
    const type = group === "plugins" ? "plugin" : group === "subagents" ? "subagent" : group === "instructions" ? "instruction" : undefined;
    if (!name || !type || seen.has(group + "/" + name)) continue;
    seen.add(group + "/" + name);
    observeConfigured(context, type, name, snapshot.digest);
  }
}

export function skillProvenance(snapshot?: SkillSnapshot): Record<string, string> {
  return snapshot
    ? { solverResourceContent: snapshot.digest, solverSkillCount: String(snapshot.skills.length) }
    : {};
}
export function solverResourceRoles(name: string): ResourceRole[] {
  if (!solverNames.includes(name)) return [];
  const caps = solverCapabilities(name);
  const profile = solverProfile(name);
  const roles: ResourceRole[] = [];
  if (caps.resources.includes("skills")) roles.push({ ...standaloneSkill });
  for (const group of ["plugins", "extensions", "packages", "tools", "middleware", "subagents"]) {
    if (caps.resources.includes(group) && !caps.aliases[group])
      roles.push({
        role: group === "middleware" ? group : group.slice(0, -1),
        pattern: group + "/*/**",
        format: name,
      });
  }
  for (const file of caps.instructions ?? [])
    roles.push({
      role: "instructions",
      pattern: resourceLocation(name, "instructions/" + file).path,
      format: "markdown",
    });
  if (caps.nativeConfig)
    roles.push({
      role: profile.configRole ?? "config",
      pattern: caps.nativeConfig,
      format: caps.nativeConfig.split(".").pop()!,
    });
  for (const role of profile.extraRoles ?? []) roles.push({ ...role });
  return roles;
}

export function resourcePath(
  name: string,
  config: Record<string, unknown>,
): string | undefined {
  if (config.resources === undefined) return;
  if (!solverResourceRoles(name).length) throw new TypeError(name + " does not support resources");
  const resources = expectRecord(config.resources, "solver.config.resources");
  rejectUnknown(resources, ["path"], "solver.config.resources");
  return expectNonEmptyString(resources.path, "solver.config.resources.path");
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new TypeError("Expected a real resource directory: " + path);
  return (await readdir(path)).sort();
}

// Capture the selected files only. Auxiliary trees retain their relative paths and executable bits.
export async function readSkillSnapshot(root: string, signal?: AbortSignal): Promise<SkillSnapshot> {
  signal?.throwIfAborted();
  const entries = await directory(root);
  const extra: ResourceFile[] = [];
  const serverList: unknown[] = [];
  let native: Record<string, unknown> | undefined;
  for (const dir of entries) {
    if (dir === "skills") continue;
    if (!["native", "mcp", "plugins", "subagents", "instructions"].includes(dir))
      throw new TypeError("Unexpected solver resource " + dir);
    await directory(join(root, dir));
    for (const item of await collectFiles(join(root, dir), signal)) {
      const file = { ...item, path: dir + "/" + item.path };
      if (dir === "native") {
        if (native || !["config.toml", "settings.json", "config.json"].includes(item.path))
          throw new TypeError("Invalid native config path");
        native = parseNative(file);
      } else if (dir === "subagents") {
        if (item.path.endsWith(".toml")) validateCodexAgent(item.path, item.data);
        else if (!/^[\w-]+\/agent\.md$/u.test(item.path)) throw new TypeError("Invalid agent file");
      } else if (dir === "instructions") {
        if (!/^[A-Z]+\.md$/u.test(item.path)) throw new TypeError("Invalid native instructions");
      } else if (dir === "mcp") {
        const server = JSON.parse(Buffer.from(item.data, "base64").toString("utf8"));
        if (server?.name + ".json" !== item.path) throw new TypeError("Invalid MCP resource name");
        serverList.push(server);
      } else if (!item.path.includes("/")) throw new TypeError("Expected plugins/<name>/");
      extra.push(file);
    }
  }
  const servers = serverList.length ? parseResourceServers(serverList) : undefined;

  const names = entries.includes("skills") ? await directory(join(root, "skills")) : [];
  if ((!names.length && !extra.length) || names.length > 128) throw new TypeError("Expected 1 to 128 skills");
  const skills: SkillSnapshot["skills"] = [];
  let total = 0;
  for (const name of names) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || name.length > 64)
      throw new TypeError("Invalid skill name: " + name);
    const path = join(root, "skills", name);
    const files = await directory(path);
    if (
      !files.includes("SKILL.md") ||
      files.some((f) => !["SKILL.md", "scripts", "references", "assets", "agents"].includes(f))
    )
      throw new TypeError(name + " must contain only SKILL.md, scripts/, references/, assets/ or agents/openai.yaml");
    const attachments: ResourceFile[] = [];
    for (const part of files.filter((f) => f !== "SKILL.md")) {
      await directory(join(path, part));
      for (const f of await collectFiles(join(path, part), signal)) {
        if (part === "agents") {
          if (f.path !== "openai.yaml" || f.executable) throw new TypeError("Expected agents/openai.yaml");
          const yaml = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(f.data, "base64"));
          const settings = expectRecord(parse(yaml, { maxAliasCount: 0 }), "agents/openai.yaml");
          // Dependencies can introduce MCP servers outside the solver's declared tool policy.
          rejectUnknown(settings, ["interface", "policy"], "agents/openai.yaml");
          if (settings.interface !== undefined) expectRecord(settings.interface, "skill interface");
          if (settings.policy !== undefined) {
            const policy = expectRecord(settings.policy, "skill policy");
            rejectUnknown(policy, ["allow_implicit_invocation"], "skill policy");
            if (typeof policy.allow_implicit_invocation !== "boolean")
              throw new TypeError("Expected boolean allow_implicit_invocation");
          }
        }
        attachments.push({ ...f, path: part + "/" + f.path });
      }
    }
    const file = join(path, "SKILL.md");
    const info = await lstat(file);
    total += info.size;
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || total > 1048576)
      throw new TypeError("Invalid or oversized SKILL.md for " + name);
    const bytes = await readFile(file, { signal });
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n(?=\s*\S)/u.exec(text);
    if (bytes.length !== info.size || !header?.[1] || text.includes("\0"))
      throw new TypeError("Invalid skill front matter or body: " + name);
    const meta = expectRecord(parse(header[1], { maxAliasCount: 0 }), "skill front matter");
    rejectUnknown(meta, ["name", "description", "metadata"], "skill front matter");
    if (meta.metadata !== undefined)
      for (const entry of Object.values(expectRecord(meta.metadata, "skill metadata")))
        expectNonEmptyString(entry, "skill metadata value");
    if (meta.name !== name) throw new TypeError("Skill name does not match directory: " + name);
    expectNonEmptyString(meta.description, "skill description");
    skills.push({ name, text, ...(attachments.length ? { files: attachments } : {}) });
  }
  const data = JSON.stringify(extra.length ? { skills, extra } : skills);
  if (Buffer.byteLength(data) > 48 * 1024 * 1024) throw new TypeError("Solver resources too large");
  return {
    skills,
    ...(extra.length ? { extra } : {}),
    ...(native ? { native } : {}),
    ...(servers ? { servers } : {}),
    digest: createHash("sha256").update(data).digest("hex"),
  };
}

// Use the existing content-addressed archive, keeping resource files outside
// the selected runtime subtree so the build inventory is invariant.
export async function withSkillSnapshot(
  input: SolverRuntimeInput | undefined,
  path: string | undefined,
  directory: string,
  signal: AbortSignal,
): Promise<SolverRuntimeInput | undefined> {
  if (!path) return input;
  return stageRuntimeResources(input, async (add) => {
    const snapshot = await readSkillSnapshot(resolve(directory, path), signal);
    for (const file of snapshotFiles(snapshot)) await add(file);
  }, signal);
}

export async function boundSkills(
  binding: SolverRuntimeBinding | undefined,
  path: string | undefined,
  directory: string,
  signal?: AbortSignal,
): Promise<SkillSnapshot | undefined> {
  if (!path) return;
  return readSkillSnapshot(boundResourcePath(binding, path, directory), signal);
}

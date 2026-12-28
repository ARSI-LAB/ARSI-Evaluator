import { activationFile, hasActivation, selectResources } from "./activation.js";
import { isSensitiveRuntimeFile } from "../../../runtimes/shared/runtime-source.js";
import { checkout } from "./git-checkout.js";
import { basename, join, resolve } from "node:path";
import { lstat, readFile, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { inspectResources, solverProfile, parseResourceServers, resourceLocation, solverCapabilities } from "./capabilities.js";
import { collectFiles, identity, safePart, saveFile, type ResourceFile } from "./resource-files.js";
import { readSkillSnapshot, validateSnapshot } from "./resources.js";

async function publish(files: ResourceFile[], signal?: AbortSignal, validate?: (path: string) => Promise<void>) {
  const base = join(homedir(), ".cache", "arsi-evaluator", "resources");
  await mkdir(base, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(base, "stage-"));
  try {
    for (const file of files) await saveFile(stage, file, signal);
    await validate?.(stage);
    signal?.throwIfAborted();
    const digest = identity(await collectFiles(stage, signal));
    const dest = join(base, digest);
    try {
      await rename(stage, dest);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      if (identity(await collectFiles(dest, signal)) !== digest)
        throw new Error("Resource cache content mismatch");
    }
    return dest;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

// pnpm can hard-link published package assets into its store. Materialize only these
// fixed package files. User-supplied paths must still go through collectFiles.
async function packagedFiles(name: string, signal?: AbortSignal): Promise<ResourceFile[]> {
  const { tree, packagedFiles: files } = solverProfile(name);
  if (!tree || !files) throw new TypeError("Missing built-in resources for " + name);
  return Promise.all(
    files.map(async (path) => {
      const file = new URL(`../../../runtimes/${tree}/assets/default/${path}`, import.meta.url);
      if (!(await lstat(file)).isFile()) throw new TypeError("Invalid packaged resource " + path);
      const data = await readFile(file, { signal });
      return { path, data: data.toString("base64"), executable: false };
    }),
  );
}

export async function preparedDefaults(name: string, signal?: AbortSignal) {
  return publish(
    await packagedFiles(name, signal),
    signal,
    async (path) => {
      await inspectResources(path, name);
    },
  );
}

/** Ordinary files required when assembling a partial resource list. */
export async function defaultResourceFiles(name: string, signal?: AbortSignal): Promise<ResourceFile[]> {
  return solverProfile(name).includeDefaultsInLists ? packagedFiles(name, signal) : [];
}

export async function resolveSolverResources(
  name: string,
  value: unknown,
  directory: string,
  policy: Record<string, unknown> = {},
  signal?: AbortSignal,
  network?: import("../../../core/contracts/network.js").NetworkSettings,
  /** Additional caller policy on the complete tree, before any cache publication. */
  validateInventory?: (directory: string, signal?: AbortSignal, skillFiles?: readonly string[]) => Promise<void>,
) {
  signal?.throwIfAborted();
  const profile = solverProfile(name);
  const caps = solverCapabilities(name);
  const config = expectRecord(value, "resources");
  rejectUnknown(config, ["path", ...(name === "simpleagent" ? ["settings"] : []), ...(caps.activation.length ? ["activation"] : []), ...caps.resources], name + ".resources");
  const { path, mcpServers, activation, settings, ...groups } = config;
  const inline = settings === undefined ? undefined : expectRecord(settings, "resources.settings");
  const root = path === undefined ? undefined : resolve(directory, expectNonEmptyString(path, "resources.path"));
  const servers = mcpServers === undefined ? undefined : parseResourceServers(mcpServers, name);
  const inlineNames = new Set(servers?.map(server => server.name.toLowerCase()));
  const checkServer = (file: string) => {
    if (caps.resourceTree === "pi" && file.startsWith("mcp/") &&
        inlineNames.has(basename(file, ".json").toLowerCase()))
      throw new TypeError("Duplicate MCP server in resource directory and mcpServers");
  };
  const files: ResourceFile[] = [];
  const commits: Record<string, string> = {};
  const targets = new Set<string>();
  let bytes = 0;
  const add = (file: ResourceFile) => {
    if (isSensitiveRuntimeFile(file.path) || file.path.split("/").some(isSensitiveRuntimeFile))
      throw new TypeError("Remove private state from resource " + file.path);
    bytes += Buffer.byteLength(file.data, "base64");
    if (bytes > 32 * 1024 * 1024 || targets.size >= 4096) throw new TypeError("Resource tree too large");
    if (targets.has(file.path.toLowerCase())) throw new TypeError("Duplicate resource " + file.path);
    targets.add(file.path.toLowerCase());
    files.push(file);
  };
  if (root !== undefined) {
    if (Object.keys(groups).length) throw new TypeError("Choose a resource root or resource lists");
    if (!inline && (!servers || !caps.snapshot) && activation === undefined && !(await hasActivation(root))) {
      if (servers && policy.mcp === "disabled") throw new TypeError("MCP resources conflict with mcp: disabled");
      // A caller can start a new inventory with an empty directory.
      if (caps.snapshot) {
        await validateInventory?.(root, signal);
        if ((await readdir(root)).length) validateSnapshot(await readSkillSnapshot(root, signal), name, policy);
      } else {
        const tree = await inspectResources(root, caps.resourceTree ?? name, undefined, async file => {
          checkServer(file);
          if (file.split("/").some(isSensitiveRuntimeFile)) throw new TypeError("Remove private state from resource " + file);
          if (policy.mcp === "disabled" && file.startsWith("mcp/"))
            throw new TypeError("MCP resources conflict with mcp: disabled");
        });
        await validateInventory?.(root, signal, tree.skillFiles);
        if (policy.skills === "disabled" && tree.hasSkills)
          throw new TypeError("Skill resources conflict with skills: disabled");
      }
      return { path: root, servers, commits };
    }
    for (const f of await collectFiles(root, signal))
      if (!inline || f.path !== "settings.json") add(f);
  }
  if (servers && caps.snapshot)
    for (const server of servers)
      add({
        path: resourceLocation(name, "mcpServers/" + server.name).path,
        data: Buffer.from(JSON.stringify(server, null, 2) + "\n").toString("base64"),
        executable: false,
      });
  const work = await mkdtemp(join(tmpdir(), "solver-sources-"));
  try {
    const seen = new Set<string>();
    if (!root) for (const file of await defaultResourceFiles(name, signal)) add(file);
    for (const [role, sources] of Object.entries(groups)) {
      const kind = caps.aliases[role] ?? role;
      const items = kind === "nativeConfig" ? [sources] : sources;
      if (!Array.isArray(items) || !items.length) throw new TypeError("Expected nonempty list for " + kind);
      for (const item of items) {
        const source =
          typeof item === "string"
            ? { path: resolve(directory, expectNonEmptyString(item, kind)), commit: undefined }
            : await checkout(item, work, signal, false, network);
        const root = source.path;
        const stat = await lstat(root);
        if (kind === "instructions") {
          const file = basename(root);
          if (!stat.isFile() || !caps.instructions?.includes(file))
            throw new TypeError("Expected a supported instruction file");
          const target = resourceLocation(name, "instructions/" + file).path;
          const [content] = await collectFiles(root, signal);
          add({ ...content!, path: target, executable: false });
          if (source.commit) commits[target] = source.commit;
          continue;
        }
        if (kind === "nativeConfig") {
          if (!stat.isFile()) throw new TypeError("Expected a native configuration file");
          const target = caps.nativeConfig!;
          const [file] = await collectFiles(root, signal);
          add({ ...file!, path: target, executable: false });
          if (source.commit) commits[target] = source.commit;
          continue;
        }
        if (!stat.isDirectory()) throw new TypeError("Expected a resource directory for " + kind);
        const roots =
          kind === "skills" && !(await readdir(root)).includes("SKILL.md")
            ? (await readdir(root)).sort().map((part) => join(root, safePart(part)))
            : [root];
        if (!roots.length) throw new TypeError("No resources in " + root);
        for (const dir of roots) {
          const prefix = resourceLocation(name, role + "/" + safePart(basename(dir))).path;
          if (seen.has(prefix.toLowerCase())) throw new TypeError("Duplicate resource " + prefix);
          seen.add(prefix.toLowerCase());
          const contents = await collectFiles(dir, signal);
          profile.validateDirectory?.({ role, kind, prefix, files: contents });
          if (
            contents.some((f) => !f.path) ||
            (kind === "skills" && !contents.some((f) => f.path === "SKILL.md"))
          )
            throw new TypeError("Invalid " + prefix);
          for (const file of contents) add({ ...file, path: prefix + "/" + file.path });
          if (source.commit) commits[prefix] = source.commit;
        }
      }
    }
    if (inline) {
      const index = files.findIndex(file => file.path === "settings.json");
      if (index >= 0) {
        const [old] = files.splice(index, 1);
        targets.delete("settings.json");
        bytes -= Buffer.byteLength(old!.data, "base64");
      }
      add({ path: "settings.json", data: Buffer.from(JSON.stringify(inline, null, 2) + "\n").toString("base64"), executable: false });
    }
    const validate = async (target: string, active: boolean, inventory: boolean) => {
      if (caps.snapshot) {
        if (inventory) await validateInventory?.(target, signal);
        validateSnapshot(await readSkillSnapshot(target, signal), name, active ? policy : {});
      } else {
        const tree = await inspectResources(target, caps.resourceTree ?? name, undefined, async file => checkServer(file));
        if (inventory) await validateInventory?.(target, signal, tree.skillFiles);
        if (active && policy.skills === "disabled" && tree.hasSkills)
          throw new TypeError("Skill resources conflict with skills: disabled");
      }
    };
    const effective = selectResources(caps, files, caps.snapshot ? undefined : servers, activation);
    if (policy.mcp === "disabled" && (effective.servers?.length || effective.files.some(file => file.path.startsWith("mcp/"))))
      throw new TypeError("MCP resources conflict with mcp: disabled");
    if (policy.skills === "disabled" && effective.files.some(file => file.path.startsWith("skills/")))
      throw new TypeError("Skill resources conflict with skills: disabled");
    if (!files.length && !servers) throw new TypeError("Expected at least one resource");
    // Both views must pass before publishing either one. Use the same immutable
    // file bytes for validation and publication, including inactive attachments.
    const full = files.filter(file => file.path !== activationFile);
    const stage = async (items: ResourceFile[]) => {
      const path = await mkdtemp(join(work, "check-"));
      for (const item of items) await saveFile(path, item, signal);
      return path;
    };
    if (full.length) {
      const all = await stage(full);
      const same = full.length === effective.files.length;
      await validate(all, same, true);
      if (!same && effective.files.length) await validate(await stage(effective.files), true, false);
    }
    // A local editor can retain the complete inventory for later reactivation.
    // Only path and servers are consumed by the runner.
    const inventoryPath = !effective.states ? undefined :
      root && !inline && activation === undefined && !servers ? root :
      await publish([...files, ...(activation === undefined ? [] : [{
        path: activationFile, executable: false,
        data: Buffer.from(JSON.stringify(effective.states, null, 2) + "\n").toString("base64"),
      }])], signal);
    const target = effective.files.length ? await publish(effective.files, signal) : undefined;
    return { path: target, servers: effective.servers, commits, ...(effective.selections && { selections: effective.selections }), ...(inventoryPath ? { inventoryPath } : {}) };
  } finally {
    await rm(work, { force: true, recursive: true });
  }
}

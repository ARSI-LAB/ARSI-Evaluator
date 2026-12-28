import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { isDeepStrictEqual } from "node:util";
import { expectRecord } from "../../../core/validation/input.js";
import { resourceLocation, type ResourceServers, type solverCapabilities } from "./capabilities.js";
import type { ResourceFile } from "./resource-files.js";

type Profile = ReturnType<typeof solverCapabilities>;
export const activationFile = "activation.json";

export async function hasActivation(root: string) {
  try {
    const info = await lstat(join(root, activationFile));
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536)
      throw new TypeError("Expected a regular activation.json up to 64 KiB");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// These are input selection rules. Only selected files reach a Solver runtime.
// They cannot grant access to any host registry, marketplace or tool.
function readStates(file: ResourceFile) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.data, "base64"));
  const doc = parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" });
  const states: unknown = JSON.parse(text);
  if (doc.errors.length || doc.warnings.length || !isDeepStrictEqual(doc.toJS({ maxAliasCount: 0 }), states))
    throw new TypeError("Ambiguous resource activation document");
  return states;
}

export function selectResources(
  caps: Profile, inventory: ResourceFile[], servers?: ResourceServers, input?: unknown,
) {
  const file = inventory.find(item => item.path === activationFile);
  if (file && input !== undefined) throw new TypeError("Specify resource activation only once");
  if (!file && input === undefined) return { files: inventory, servers, states: undefined };
  const states = expectRecord(file ? readStates(file) : input, "resources.activation");
  if (!Object.keys(states).length || Object.keys(states).length > 1024 || Buffer.byteLength(JSON.stringify(states)) > 65536)
    throw new TypeError("Expected a bounded nonempty activation map");
  const normalized: Record<string, boolean> = {};
  const selected = new Set<string>();
  const excluded = new Set<string>();
  const disabledServers = new Set<string>();
  for (const [id, enabled] of Object.entries(states)) {
    const [role, name, ...extra] = id.split("/");
    if (!role || !name || extra.length || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(name) ||
        !caps.activation.includes(role) || typeof enabled !== "boolean")
      throw new TypeError("Invalid resource activation " + id);
    const location = resourceLocation(caps.name, id);
    const key = location.id;
    if (selected.has(key.toLowerCase())) throw new TypeError("Duplicate resource activation " + key);
    selected.add(key.toLowerCase());
    if (file && key !== id) throw new TypeError("Use canonical resource ID " + key + " in activation.json");
    const paths = inventory.filter(item => location.directory
      ? item.path.startsWith(location.path + "/") : item.path === location.path);
    const server = role === "mcpServers" && servers?.some(item => item.name === name);
    if (!paths.length && !server) throw new TypeError("Unknown resource activation " + key);
    if (paths.length) normalized[key] = enabled;
    if (!enabled) {
      for (const item of paths) excluded.add(item.path);
      if (server) disabledServers.add(name);
    }
  }
  const remaining = servers?.filter(server => !disabledServers.has(server.name));
  return {
    selections: states,
    states: Object.keys(normalized).length ? normalized : undefined,
    files: inventory.filter(item => item !== file && !excluded.has(item.path)),
    servers: remaining?.length ? remaining : undefined,
  };
}

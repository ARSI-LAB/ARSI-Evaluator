import type { ResourceFile } from "./resource-files.js";
import { solverCapabilities } from "./capabilities.js";
import { expectRecord } from "../../../core/validation/input.js";

export function validatePlugins(files: ResourceFile[], name: string, policy: Record<string, unknown>) {
  const caps = solverCapabilities(name);
  const groups = new Map<string, ResourceFile[]>();
  for (const file of files) {
    if (!file.path.startsWith("plugins/")) continue;
    const id = file.path.split("/")[1]!;
    if (!/^[a-zA-Z0-9][\w.-]{0,95}$/u.test(id)) throw new TypeError("Invalid plugin name");
    const group = groups.get(id) ?? [];
    group.push(file);
    groups.set(id, group);
  }
  const ids = new Set<string>();
  for (const [id, group] of groups) {
    if (ids.has(id.toLowerCase())) throw new TypeError("Duplicate plugin " + id);
    ids.add(id.toLowerCase());
    if (!caps.pluginLoader) throw new TypeError(name + " cannot load plugins");
    if (caps.pluginLoader === "environment") continue;
    const prefix = "plugins/" + id + "/";
    const byPath = new Map(group.map((f) => [f.path.slice(prefix.length), f]));
    const manifest = caps.manifests.find((p) => byPath.has(p));
    if (!manifest)
      throw new TypeError(
        "Missing " + name + " plugin manifest or entry in " + id + " (" + caps.manifests.join(", ") + ")",
      );
    const meta = manifest.endsWith(".json")
      ? expectRecord(JSON.parse(Buffer.from(byPath.get(manifest)!.data, "base64").toString("utf8")), manifest)
      : {};
    if (caps.pluginLoader !== "module" && meta.name !== id)
      throw new TypeError("Plugin manifest name must match directory " + id);
    const keys = [...byPath.keys(), ...Object.keys(meta)];
    if (policy.skills === "disabled" && keys.some((k) => /^skills(?:\/|$)/i.test(k)))
      throw new TypeError("Plugin skills conflict with disabled skills");
    if (policy.mcp === "disabled" && keys.some((k) => /(^|\/)\.?mcp(?:Servers|_servers|\.json|$)/i.test(k)))
      throw new TypeError("Plugin MCP conflicts with disabled MCP");
    if (policy.subagent === "disabled" && keys.some((k) => /^agents(?:\/|$)/i.test(k)))
      throw new TypeError("Plugin agents conflict with disabled subagents");
    for (const k of ["skills", "agents", "commands", "hooks", "mcpServers", "main", "module", "exports"]) {
      const value = meta[k];
      for (const v of Array.isArray(value) ? value : [value]) {
        if (typeof v === "string" && (/^(?:[a-z]+:|[\\/])/i.test(v) || v.split(/[\\/]/).includes("..")))
          throw new TypeError("Expected plugin-local path for " + k);
      }
    }
  }
}

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import type { DifyConsoleClient } from "./console.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";

// Dify installs plugins at workspace scope. Candidates can require an existing
// integration, but importing a candidate must not install or upgrade it.
export async function workflowPlugins(root: string) {
  const dir = join(root, "plugins");
  const dirs = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const required = new Set<string>();
  if (!dirs.length) return required;
  const workflow = parse(await readFile(join(root, "workflow.yaml"), "utf8"), { maxAliasCount: 0 });
  for (const id of dirs) {
    const folder = join(dir, id);
    if ((await readdir(folder)).join() !== "dependency.json")
      throw new Error("Expected one Dify dependency.json per plugin");
    const spec = expectRecord(
      JSON.parse(await readFile(join(folder, "dependency.json"), "utf8")),
      "Dify dependency",
    );
    rejectUnknown(spec, ["identifier"], "Dify dependency");
    const value = spec.identifier;
    if (
      typeof value !== "string" ||
      !/^[-\w.]+\/[-\w.]+:[-\w.+]+@[a-f0-9]{64}$/i.test(value) ||
      required.has(value)
    )
      throw new Error("Expected a distinct, versioned Dify plugin identifier");
    if (
      !Array.isArray(workflow?.dependencies) ||
      !workflow.dependencies.some((dep: unknown) => {
        const item = expectRecord(dep, "Dify dependency");
        return (
          item.type === "marketplace" &&
          expectRecord(item.value, "Dify dependency").marketplace_plugin_unique_identifier === value
        );
      })
    )
      throw new Error("Dify plugin must match a workflow marketplace dependency");
    required.add(value);
  }
  return required;
}

export async function checkWorkspacePlugins(client: Pick<DifyConsoleClient, "call">, required: Set<string>) {
  const pending = new Set(required);
  for (let page = 1; pending.size && page <= 100; page++) {
    const response = await client.call(
      "GET",
      "/console/api/workspaces/current/plugin/list?page=" + page + "&page_size=256",
    );
    if (response.status !== 200) throw new Error("Cannot verify Dify workspace plugins");
    const { plugins, total } = expectRecord(response.body, "Dify workspace");
    if (!Array.isArray(plugins) || typeof total !== "number")
      throw new Error("Invalid Dify plugin inventory");
    for (const plugin of plugins) pending.delete(plugin?.plugin_unique_identifier);
    if (!plugins.length || page * 256 >= total) break;
  }
  if (pending.size) throw new Error("Required Dify plugin version is missing from this workspace");
}

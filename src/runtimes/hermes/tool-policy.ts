import { readdir, readFile } from "node:fs/promises";
import { parse } from "yaml";
import { checkedPath } from "../../core/artifacts/artifacts.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { type SolverToolPolicy, unsupportedToolPolicy } from "../shared/solver-tool-policy.js";

export function hermesLocalTools(policy: SolverToolPolicy): boolean {
  return policy.webSearch === "disabled" && policy.webFetch === "disabled" &&
    !policy.tools && !policy.mcp && !policy.skills && !policy.subagent;
}

export function supportsHermesPolicy(policy: SolverToolPolicy): boolean {
  return hermesLocalTools(policy) ||
    Object.keys(policy).every(key => key === "webSearch" && policy.webSearch === "enabled");
}

// Hermes installs every declared plugin. A CLI toolset cannot constrain
// executable plugin hooks, so only inert descriptors are admitted here.
export async function checkHermesLocalResources(root: string, signal: AbortSignal) {
  const read = async (name: string) => expectRecord(parse(await readFile(await checkedPath(root, name),
    { encoding: "utf8", signal })), name);
  if(!(await readdir(root)).includes("plugins"))return;
  const plugins=await readdir(await checkedPath(root,"plugins"));
  if (!plugins.length) unsupportedToolPolicy("hermes", "invalid plugin list");
  for (const plugin of plugins) {
    const path="plugins/"+plugin;
    const files = await readdir(await checkedPath(root, path));
    if (files.length !== 1 || files[0] !== "plugin.yaml")
      unsupportedToolPolicy("hermes", "locked execution cannot load plugin code");
    rejectUnknown(await read(path + "/plugin.yaml"), ["name", "description", "version"], "locked Hermes plugin");
  }
}

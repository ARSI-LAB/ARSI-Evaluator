import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { scanTree } from "../../shared/resource-tree.mjs";

export async function inspect(root, expected, visitFile) {
  const { result, paths } = await scanTree(root, "deepagents",
    ["langgraph.json"], expected, visitFile);
  const entry = JSON.parse(await readFile(join(root, "langgraph.json"), "utf8")).graphs?.agent;
  const match =
    typeof entry === "string" && /^(?:\.\/)?([a-zA-Z0-9_./-]+\.py):build_agent_for_run$/u.exec(entry);
  if (!match || !paths.has(match[1]))
    throw new Error("Expected an in-project DeepAgents module with build_agent_for_run");
  result.factoryModule = match[1];
  return result;
}

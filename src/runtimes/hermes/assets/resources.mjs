import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { scanTree } from "../../shared/resource-tree.mjs";

export async function inspect(root, expected, visitFile) {
  const { result, paths } = await scanTree(root, "hermes",
    ["plugins/", "skills/"], expected, visitFile);
  if ([...paths].some(p => p.startsWith("plugins/"))) {
    for (const dir of await readdir(join(root, "plugins"))) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(dir)) throw new Error("Invalid plugin directory");
    }
  }
  return result;
}

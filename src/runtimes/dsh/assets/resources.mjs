import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { scanTree } from "../../shared/resource-tree.mjs";

export async function inspect(root, expected, visitFile) {
  const { result, paths } = await scanTree(root, "dsh",
    ["plugins/", "skills/", "cordis.patch.yml"], expected, visitFile);
  if ([...paths].some(p => p.startsWith("plugins/"))) {
    const names = new Set();
    for (const dir of await readdir(join(root, "plugins"))) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(dir)) throw new Error("Invalid plugin directory");
      const meta = JSON.parse(await readFile(join(root, "plugins", dir, "package.json"), "utf8"));
      const id = meta.name;
      const range = meta.peerDependencies?.["@deepseek-ai/dsh"];
      if (range !== undefined) {
        if (
          typeof range !== "string" ||
          !range.trim() ||
          (result.harness.versionRange !== "*" && result.harness.versionRange !== range)
        )
          throw new Error("Conflicting DSH peer dependencies");
        result.harness.versionRange = range;
      }
      if (typeof id !== "string" || !id || names.has(id))
        throw new Error("Expected distinct DSH plugin names");
      names.add(id);
    }
  }
  return result;
}

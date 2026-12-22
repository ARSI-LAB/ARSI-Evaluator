import { scanTree } from "../../shared/resource-tree.mjs";

export async function inspect(root, expected, visitFile) {
  const { result } = await scanTree(root, "jiuwenswarm",
    ["config/", "skills/", "packages/", "templates/", "agent/", "plugins/"], expected, visitFile);
  return result;
}

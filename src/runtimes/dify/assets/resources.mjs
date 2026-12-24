import { scanTree } from "../../shared/resource-tree.mjs";

export async function inspect(root, expected, visitFile) {
  const { result } = await scanTree(root, "dify",
    ["workflow.yaml"], expected, visitFile);
  return result;
}

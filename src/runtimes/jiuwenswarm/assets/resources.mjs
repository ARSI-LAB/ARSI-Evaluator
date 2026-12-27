import { parse } from "yaml";
import { assertCandidatePath, checkNativeSettings, scanTree } from "../../shared/resource-tree.mjs";

// templates/ overlays the native home. Keep packaged code and Skill references
// opaque, but apply the same rules to every writable profile and workspace.
function validatePath(path) {
  if (path.startsWith("initial-memory/")) {
    if (!["initial-memory/MEMORY.md", "initial-memory/memory.db"].includes(path))
      throw new Error("Expected a standalone JiuwenSwarm initial memory snapshot");
    return;
  }
  const target = path.replace(/^templates\//u, "");
  if (/^(?:skills|plugins|packages|agent\/workspace\/(?:skills|plugins))\//u.test(target)) return;
  for (const part of target.split("/")) assertCandidatePath(part);
  if (/^(?:agent\/(?:workspace\/)?)?memory(?:\/|$)/iu.test(target))
    throw new Error("Declare JiuwenSwarm memory explicitly under initial-memory/");
}

// An empty native template declares no installed Skills. Populated records
// belong to the previous installation and must be regenerated from manifests.
function emptySkillState(content) {
  try {
    const state = JSON.parse(content.toString("utf8"));
    return state && typeof state === "object" && !Array.isArray(state) &&
      Object.entries(state).every(([key, entries]) =>
        ["marketplaces", "installed_plugins", "local_skills"].includes(key) &&
        Array.isArray(entries) && entries.length === 0);
  } catch {
    return false;
  }
}

export async function inspect(root, expected, visitFile) {
  const { result } = await scanTree(root, "jiuwenswarm",
    ["config/", "skills/", "packages/", "templates/", "agent/", "plugins/", "initial-memory/"], expected,
    async (path, content, executable) => {
      if (/^(?:templates\/)?agent\/workspace\/skills\/skills_state\.json$/iu.test(path) && !emptySkillState(content))
        throw new Error("Remove native runtime state from candidate: " + path);
      if (/^(?:templates\/)?config\/config\.ya?ml$/iu.test(path)) {
        let settings;
        try {
          settings = parse(content.toString("utf8"), { logLevel: "silent" });
        } catch {
          throw new Error("Invalid JiuwenSwarm configuration in " + path);
        }
        checkNativeSettings(settings, path);
      }
      await visitFile?.(path, content, executable);
    }, validatePath);
  return result;
}

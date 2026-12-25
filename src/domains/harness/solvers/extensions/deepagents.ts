import { inspect } from "../../../../runtimes/deepagents/assets/resources.mjs";
import { omitBundledResources, type ExtensionProfile } from "./profile.js";

export default {
  inspect,
  normalizeRuntimeIdentity: omitBundledResources,
  name: "deepagents",
  tree: "deepagents",
  packagedFiles: ["agent.py", "langgraph.json", "pyproject.toml"],
  includeDefaultsInLists: true,
  extraRoles: [
    { role: "graph", pattern: "langgraph.json", format: "json" },
    { role: "source", pattern: "**/*.py", format: "python" },
  ],
  validateDirectory({ kind, prefix, files }) {
    if (kind !== "skills" && !files.some(f => f.path === "__init__.py"))
      throw new TypeError("Missing __init__.py in " + prefix);
  },
  requires: "custom graphs must implement requested tool restrictions",
  groups: ["skills", "tools", "middleware", "subagents"],
} satisfies ExtensionProfile;

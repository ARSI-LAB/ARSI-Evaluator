import { inspect } from "../../../../runtimes/jiuwenswarm/assets/resources.mjs";
import { omitBundledResources, type ExtensionProfile } from "./profile.js";

export default {
  inspect,
  normalizeRuntimeIdentity: omitBundledResources,
  name: "jiuwenswarm",
  tree: "jiuwenswarm",
  packagedFiles: ["config/config.yaml"],
  validateDirectory({ role, files }) {
    const type = new Map([
      ["plugins", "plugin"], ["agentTemplates", "agent_template"], ["agentGroups", "agent_group"],
    ]).get(role);
    if (!type) return;
    const manifest = files.find(f => f.path === "manifest.json");
    if (!manifest || JSON.parse(Buffer.from(manifest.data, "base64").toString()).package_type !== type)
      throw new TypeError("Expected JiuwenSwarm " + type + " package");
  },
  groups: ["packages", "skills"],
  aliases: {
    plugins: "packages",
    agentTemplates: "packages",
    agentGroups: "packages",
  },
  nativeConfig: "config/config.yaml",
} satisfies ExtensionProfile;

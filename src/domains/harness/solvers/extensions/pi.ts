import { inspect } from "../../../../runtimes/pi/assets/resources.mjs";
import { omitBundledResources, type ExtensionProfile } from "./profile.js";

export default {
  inspect,
  normalizeRuntimeIdentity(fixed) {
    delete fixed.artifact; // Pi's artifact is the candidate resource digest.
    omitBundledResources(fixed);
  },
  name: "pi",
  instructions: ["AGENTS.md"],
  tree: "pi",
  instructionPrefix: "",
  packagedFiles: ["settings.json"],
  validateDirectory({ kind, files }) {
    if (kind === "extensions" && !files.some(f => f.path === "package.json"))
      throw new TypeError("Missing Pi package.json");
  },
  groups: ["extensions", "skills"],
  aliases: {
    plugins: "extensions",
    packages: "extensions",
  },
  nativeConfig: "settings.json",
  mcp: ["http", "sse"],
} satisfies ExtensionProfile;

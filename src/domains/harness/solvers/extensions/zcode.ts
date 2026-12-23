import type { ExtensionProfile } from "./profile.js";

export default {
  name: "zcode",
  instructions: ["AGENTS.md"],
  agentFormat: "markdown",
  loader: "marketplace",
  manifests: [
    ".zcode-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "plugin.json",
  ],
} satisfies ExtensionProfile;

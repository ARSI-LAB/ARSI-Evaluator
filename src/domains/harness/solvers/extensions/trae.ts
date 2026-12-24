import type { ExtensionProfile } from "./profile.js";

export default {
  name: "trae",
  instructions: ["AGENTS.md"],
  agentFormat: "toml",
  loader: "local-install",
  manifests: [
    ".trae-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "plugin.json",
  ],
} satisfies ExtensionProfile;

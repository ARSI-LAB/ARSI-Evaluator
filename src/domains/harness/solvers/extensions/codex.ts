import type { ExtensionProfile } from "./profile.js";

export default {
  activation: false,
  name: "codex",
  groups: ["skills", "plugins", "subagents"],
  loader: "marketplace",
  manifests: [".codex-plugin/plugin.json", "plugin.json"],
  nativeConfig: "native/config.toml",
  mcp: ["http", "stdio"],
  shell: true,
} satisfies ExtensionProfile;

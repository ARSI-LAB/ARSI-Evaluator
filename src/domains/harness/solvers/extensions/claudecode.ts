import type { ExtensionProfile } from "./profile.js";

export default {
  name: "claudecode",
  instructions: ["CLAUDE.md"],
  agentFormat: "markdown",
  loader: "directory",
  manifests: [".claude-plugin/plugin.json"],
  nativeConfig: "native/settings.json",
  mcp: ["http", "sse", "stdio"],
  namedTools: true,
} satisfies ExtensionProfile;

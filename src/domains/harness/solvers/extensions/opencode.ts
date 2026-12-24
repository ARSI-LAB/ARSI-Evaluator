import type { ExtensionProfile } from "./profile.js";

export default {
  name: "opencode",
  instructions: ["AGENTS.md"],
  agentFormat: "markdown",
  loader: "module",
  manifests: ["package.json", "index.js", "index.ts", "index.mjs"],
} satisfies ExtensionProfile;

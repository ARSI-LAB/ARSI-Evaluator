import type { ExtensionProfile } from "./profile.js";
import { adapter } from "../../../../runtimes/codebuddy/adapter.js";

export default {
  name: "codebuddy",
  instructions: ["CODEBUDDY.md"],
  agentFormat: "markdown",
  loader: "directory",
  manifests: [".codebuddy-plugin/plugin.json", ".claude-plugin/plugin.json", "package.json"],
  patchedRuntime: adapter,
} satisfies ExtensionProfile;

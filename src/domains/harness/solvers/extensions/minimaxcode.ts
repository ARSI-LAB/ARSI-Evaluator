import type { ExtensionProfile } from "./profile.js";
import { adapter } from "../../../../runtimes/minimaxcode/adapter.js";

export default {
  name: "minimaxcode",
  instructions: ["AGENTS.md"],
  agentFormat: "markdown",
  loader: "local-directory",
  manifests: [".claude-plugin/plugin.json", ".minimax-plugin/plugin.json", ".codex-plugin/plugin.json"],
  requires: "plugin list --json with local plugin discovery",
  patchedRuntime: adapter,
} satisfies ExtensionProfile;

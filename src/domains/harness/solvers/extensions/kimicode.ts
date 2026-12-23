import type { ExtensionProfile } from "./profile.js";
import { adapter } from "../../../../runtimes/kimicode/adapter.js";

export default {
  name: "kimicode",
  instructions: ["AGENTS.md"],
  agentFormat: "markdown",
  loader: "installed-index",
  manifests: ["kimi.plugin.json", ".kimi-plugin/plugin.json"],
  patchedRuntime: adapter,
} satisfies ExtensionProfile;

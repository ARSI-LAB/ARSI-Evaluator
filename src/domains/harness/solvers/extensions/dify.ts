import { inspect } from "../../../../runtimes/dify/assets/resources.mjs";
import type { ExtensionProfile } from "./profile.js";

export default {
  activation: false,
  inspect,
  name: "dify",
  tree: "dify",
  configRole: "workflow",
  groups: ["plugins"],
  controls: [],
  mcp: [],
  nativeConfig: "workflow.yaml",
  requires: "workspace integrations managed by Dify",
} satisfies ExtensionProfile;

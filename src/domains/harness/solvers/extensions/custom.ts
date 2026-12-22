import type { ExtensionProfile } from "./profile.js";

export default {
  name: "custom",
  agentFormat: "markdown",
  loader: "environment",
  requires: "the executable must read the supplied resource paths and implement the requested behavior",
  controls: [],
  nativeConfig: "native/config.json",
  mcp: ["http", "sse", "stdio"],
} satisfies ExtensionProfile;

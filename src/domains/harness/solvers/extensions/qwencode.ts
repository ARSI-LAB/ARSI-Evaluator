import type { ExtensionProfile } from "./profile.js";

export default {
  name: "qwencode",
  instructions: ["QWEN.md"],
  agentFormat: "markdown",
  loader: "extension",
  manifests: ["qwen-extension.json"],
  aliases: {
    extensions: "plugins",
  },
} satisfies ExtensionProfile;

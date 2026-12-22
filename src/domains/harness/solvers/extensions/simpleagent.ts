import pi from "./pi.js";
import type { ExtensionProfile } from "./profile.js";

export default {
  ...pi,
  name: "simpleagent",
} satisfies ExtensionProfile;

import { inspect } from "../../../../runtimes/dsh/assets/resources.mjs";
import type { ExtensionProfile } from "./profile.js";
import { DSH_VERSION } from "../../../../runtimes/dsh/runtime.js";

export default {
  inspect,
  name: "dsh",
  tree: "dsh",
  groups: ["plugins", "skills"],
  nativeConfig: "cordis.patch.yml",
  policyRuntime: { version: DSH_VERSION, when: "explicit-policy" },
  requires: "explicit tool policies require the validated release, not a local or source selection",
} satisfies ExtensionProfile;

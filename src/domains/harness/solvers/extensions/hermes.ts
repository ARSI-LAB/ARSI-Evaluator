import { inspect } from "../../../../runtimes/hermes/assets/resources.mjs";
import type { ExtensionProfile } from "./profile.js";
import { HERMES_VERSION } from "../../../../runtimes/hermes/runtime.js";

export default {
  inspect,
  name: "hermes",
  tree: "hermes",
  groups: ["plugins", "skills"],
  controls: ["webSearch", "webFetch"],
  policyRuntime: { version: HERMES_VERSION, when: "local-tools", environment: "docker", network: "model-api" },
  requires: "enable webSearch alone, or disable both webSearch and webFetch with the validated release and inert plugins",
} satisfies ExtensionProfile;

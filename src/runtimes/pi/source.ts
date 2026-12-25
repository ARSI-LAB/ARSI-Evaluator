import type { RuntimeSupport } from "../../domains/harness/contracts/runtime.js";
import { solverSource } from "../shared/solver-source.js";
import { assertHarnessVersionCompatible } from "../shared/version-range.js";
import { inspect } from "./assets/resources.mjs";
import { latestNpm } from "../shared/latest.js";
import { parseRuntimeSource } from "../shared/runtime-source.js";
import { identify, piSdkPackage, inspectPiSdk, piRuntimeInput } from "./sdk-source.js";

export const piRuntimeSupport: RuntimeSupport = {
  latest: (signal, network) => latestNpm(piSdkPackage, signal, network),
  async resolve({ directory, environment }, config) {
    const source = parseRuntimeSource(config, "project");
    const inspection = await inspectPiSdk(source, directory, process.env, environment);
    if (!source || "version" in source) return { inspection };
    const { root } = await identify(source, directory, process.env);
    if (!root) throw new TypeError("Missing Pi SDK package");
    return { inspection, path: root };
  },
};

const source = solverSource({
  name: "pi",
  inspectResources: inspect,
  async inspect({ source, directory, env, environment }, range) {
    const sdk = await inspectPiSdk(source, directory, env, environment);
    if (sdk.version && sdk.version !== "latest") assertHarnessVersionCompatible(sdk.version, range);
    return sdk;
  },
  async input({ source, directory, signal, network }, range) {
    if (source && "version" in source && source.version !== "latest")
      assertHarnessVersionCompatible(source.version, range);
    return piRuntimeInput(source, directory, signal, network);
  },
});

export const piSource = { ...source, support: piRuntimeSupport };

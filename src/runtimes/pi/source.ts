import { solverSource } from "../shared/solver-source.js";
import { assertHarnessVersionCompatible } from "../shared/version-range.js";
import { inspect } from "./assets/resources.mjs";
import { inspectPiSdk, piRuntimeInput } from "./sdk-source.js";

export const piSource = solverSource({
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

import type { EnvironmentAccess, EnvironmentSpec } from "../contracts/environment.js";

export const executionAccess: Readonly<EnvironmentAccess> = Object.freeze({
  materials: "public", workspace: "read-write", inputs: true, network: "configured",
  install: true, mounts: true, executionUser: true, outputs: "execution", authentication: "runtime",
});
export const privateAccess: Readonly<EnvironmentAccess> = Object.freeze({
  ...executionAccess, materials: "private", install: false, authentication: "none", outputs: "validation",
});

/** Validate before preparation and again at the provider boundary. Unsupported isolation fails closed. */
export function assertEnvironmentAccess(spec: EnvironmentSpec, access: EnvironmentAccess): void {
  if (!access || Object.keys(access).some(key => !Object.hasOwn(executionAccess, key)) ||
      !["public", "private"].includes(access.materials) || !["configured", "none"].includes(access.network) ||
      !["execution", "validation"].includes(access.outputs) || !["none", "runtime"].includes(access.authentication) ||
      [access.install, access.inputs, access.mounts, access.executionUser].some(value => typeof value !== "boolean"))
    throw new TypeError("Invalid environment access");
  if (access.workspace !== "read-write") throw new TypeError("Read-only workspace isolation is unavailable");
  if (access.materials === "public" && (spec.build?.visibility === "verifier" ||
      Object.values(spec.services ?? {}).some(service => service.build?.visibility === "verifier")))
    throw new TypeError("Invalid environment access to private materials");
  if (access.materials === "private" && (access.authentication !== "none" || access.install))
    throw new TypeError("Private environments cannot bind runtime credentials or install runtimes");
  if (!access.install && spec.installation) throw new TypeError("Runtime installation denied");
  if (!access.inputs && spec.initialFiles.length) throw new TypeError("Input access denied");
  if (!access.mounts && (spec.sharedLogs || spec.services)) throw new TypeError("Mounts denied");
  if (!access.executionUser && spec.executionUsers) throw new TypeError("Execution user selection denied");
  if (access.network === "none" && spec.network !== "none") throw new TypeError("Network access denied");
  if (access.outputs !== (access.materials === "public" ? "execution" : "validation"))
    throw new TypeError("Output access conflicts with material isolation");
}

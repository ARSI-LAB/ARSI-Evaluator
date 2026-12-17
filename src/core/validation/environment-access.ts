import type { EnvironmentSpec } from "../contracts/environment.js";

/** Check the entire image graph before a provider touches any build context. */
export function assertEnvironmentAccess(spec: EnvironmentSpec, access: "public" | "private"): void {
  if (access !== "public" && access !== "private") throw new TypeError("Invalid environment access");
  if (access === "public" && (spec.build?.visibility === "verifier" ||
      Object.values(spec.services ?? {}).some(service => service.build?.visibility === "verifier")))
    throw new TypeError("Invalid environment access to private materials");
  if (access === "private" && spec.installation)
    throw new TypeError("Private environments cannot install the public execution runtime");
}

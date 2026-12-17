import type { LoadedConfig } from "../../config/loaded.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { HOST_PROBES, type NetworkProbePlan } from "../../core/contracts/diagnostics.js";
export type { NetworkProbePlan } from "../../core/contracts/diagnostics.js";

export function networkProbePlan({ experiment, requirements = [] }: LoadedConfig): NetworkProbePlan {
  const urls = new Set(requirements.flatMap(r => r.datasetUrl ?? []));
  if (urls.size > 1) throw new TypeError("Conflicting dataset probe targets");
  return parseNetworkProbePlan({
    host: [...new Set(requirements.flatMap(r => r.host ?? []))],
    docker: experiment.environment.name === "docker",
    dockerBuild: requirements.some(r => r.dockerBuild),
    ...(urls.size && { datasetUrl: [...urls][0] }),
  });
}

/** The Ray worker receives only the probe choices, never experiment credentials. */
export function parseNetworkProbePlan(value: unknown): NetworkProbePlan {
  const plan = expectRecord(value, "network probe plan");
  rejectUnknown(plan, ["host", "datasetUrl", "docker", "dockerBuild"], "network probe plan");
  if (!Array.isArray(plan.host) || typeof plan.docker !== "boolean" || typeof plan.dockerBuild !== "boolean" ||
    (plan.dockerBuild && !plan.docker)) throw new TypeError("Invalid network probe plan");
  const host = plan.host.map(value => {
    const probe = HOST_PROBES.find(name => name === value);
    if (probe === undefined) throw new TypeError("Invalid host download probe");
    return probe;
  });
  let datasetUrl: string | undefined;
  if (plan.datasetUrl !== undefined) {
    if (typeof plan.datasetUrl !== "string") throw new TypeError("Invalid dataset probe URL");
    const url = new URL(plan.datasetUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new TypeError("Dataset probe requires an HTTP(S) URL without credentials");
    datasetUrl = plan.datasetUrl;
  }
  return { host, ...(datasetUrl === undefined ? {} : { datasetUrl }), docker: plan.docker, dockerBuild: plan.dockerBuild };
}

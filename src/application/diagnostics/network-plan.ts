import type { LoadedConfig } from "../../config/loaded.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { HOST_PROBES, type NetworkProbePlan } from "../../core/contracts/diagnostics.js";
export type { NetworkProbePlan } from "../../core/contracts/diagnostics.js";

export function networkProbePlan({ experiment, requirements = [] }: LoadedConfig): NetworkProbePlan {
  const urls = new Set(requirements.flatMap(r => r.datasetUrl ?? []));
  if (urls.size > 1) throw new TypeError("Conflicting dataset probe targets");
  return parseNetworkProbePlan({
    endpoints: requirements.flatMap(r => r.endpoints ?? []),
    host: [...new Set(requirements.flatMap(r => r.host ?? []))],
    docker: experiment.environment.name === "docker",
    dockerBuild: requirements.some(r => r.dockerBuild),
    ...(urls.size && { datasetUrl: [...urls][0] }),
  });
}

/** The Ray worker receives only the probe choices, never experiment credentials. */
export function parseNetworkProbePlan(value: unknown): NetworkProbePlan {
  const plan = expectRecord(value, "network probe plan");
  rejectUnknown(plan, ["host", "endpoints", "datasetUrl", "docker", "dockerBuild"], "network probe plan");
  if (!Array.isArray(plan.host) || typeof plan.docker !== "boolean" || typeof plan.dockerBuild !== "boolean" ||
    (plan.dockerBuild && !plan.docker)) throw new TypeError("Invalid network probe plan");
  const host = plan.host.map(value => {
    const probe = HOST_PROBES.find(name => name === value);
    if (probe === undefined) throw new TypeError("Invalid host download probe");
    return probe;
  });
  const endpoints = new Map<string, string>();
  if (plan.endpoints !== undefined) {
    if (!Array.isArray(plan.endpoints)) throw new TypeError("Invalid diagnostic endpoints");
    for (const value of plan.endpoints) {
      const entry = expectRecord(value, "diagnostic endpoint");
      rejectUnknown(entry, ["name", "url"], "diagnostic endpoint");
      if (typeof entry.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/u.test(entry.name) ||
          typeof entry.url !== "string") throw new TypeError("Invalid diagnostic endpoint");
      const url = new URL(entry.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
        throw new TypeError("Expected public diagnostic endpoint without credentials or query");
      if (endpoints.has(entry.name) && endpoints.get(entry.name) !== url.href)
        throw new TypeError("Conflicting diagnostic endpoint " + entry.name);
      endpoints.set(entry.name, url.href);
    }
  }
  let datasetUrl: string | undefined;
  if (plan.datasetUrl !== undefined) {
    if (typeof plan.datasetUrl !== "string") throw new TypeError("Invalid dataset probe URL");
    const url = new URL(plan.datasetUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new TypeError("Dataset probe requires an HTTP(S) URL without credentials");
    datasetUrl = plan.datasetUrl;
  }
  return { host, ...(endpoints.size && { endpoints: [...endpoints].map(([name, url]) => ({ name, url })) }), ...(datasetUrl === undefined ? {} : { datasetUrl }), docker: plan.docker, dockerBuild: plan.dockerBuild };
}

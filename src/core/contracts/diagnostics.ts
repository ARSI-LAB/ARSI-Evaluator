export const HOST_PROBES = ["huggingface", "github-api", "github-file", "npm", "python-index"] as const;
export type HostProbe = typeof HOST_PROBES[number];
export type NetworkProbePlan = {
  host: readonly HostProbe[];
  datasetUrl?: string;
  /** Public, credential-free endpoints supporting a read-only HEAD check. */
  endpoints?: readonly { name: string; url: string }[];
  docker: boolean;
  dockerBuild: boolean;
};

export interface DiagnosticContributor {
  requirements(config: import("./config.js").EffectiveConfig): Partial<NetworkProbePlan>;
}

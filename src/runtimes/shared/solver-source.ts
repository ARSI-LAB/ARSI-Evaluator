import { resolve } from "node:path";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { RuntimeSupport } from "../../domains/harness/contracts/runtime.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import type { InspectResources, ResourceIdentity } from "./resource-tree.mjs";
import { unavailable, type RuntimeSource } from "./runtime-source.js";
import type { SolverToolPolicy } from "./solver-tool-policy.js";

type SourceRequest = {
  resources: string | undefined;
  source: RuntimeSource | undefined;
  directory: string;
  signal: AbortSignal;
  environment: string | undefined;
};

export type SourceInput = SourceRequest & { network: NetworkAccess | undefined };
export type SourceInspection = SourceRequest & { env: NodeJS.ProcessEnv; policy: SolverToolPolicy };
export type SolverSource<R extends ResourceIdentity = ResourceIdentity> = {
  support?: RuntimeSupport;
  name: string;
  inspectResources: InspectResources<R>;
  inspect(request: SourceInspection): Promise<SolverRuntimeInspection>;
  input(request: SourceInput): Promise<SolverRuntimeInput | undefined>;
};

/** Read native constraints before resolving a version, both for preview and for submission. */
export function solverSource<R extends ResourceIdentity>(adapter: {
  name: string;
  inspectResources: InspectResources<R>;
  inspect(request: SourceInspection, range: string): Promise<SolverRuntimeInspection>;
  input(request: SourceInput, range: string): Promise<SolverRuntimeInput | undefined>;
}): SolverSource<R> {
  const { name, inspectResources } = adapter;
  async function constraints({ resources, signal, directory }: SourceRequest, policy?: SolverToolPolicy) {
    signal.throwIfAborted();
    if (!resources) return "*";
    const identity = await inspectResources(resolve(directory, resources));
    if (identity.hasSkills && policy?.skills === "disabled")
      throw unavailable(name, "Skill resources conflict with skills: disabled");
    return identity.harness.versionRange;
  }
  return {
    name,
    inspectResources,
    async inspect(request) {
      try {
        return await adapter.inspect(request, await constraints(request, request.policy));
      } catch (error) {
        request.signal.throwIfAborted();
        const { source } = request;
        return {
          harness: name,
          source: !source ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local",
          kind: "unknown",
          status: "unavailable",
          diagnostic: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async input(request) {
      return adapter.input(request, await constraints(request));
    },
  };
}

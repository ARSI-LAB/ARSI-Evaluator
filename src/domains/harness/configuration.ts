import { resolveRuntimeProject } from "./solvers/git-project.js";
import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { normalizeCapabilities, parseServers, solverNames, type Servers } from "./solvers/capabilities.js";
import { resolveSolverResources } from "./solvers/resolve-resources.js";
import { expectRecord, expectNonEmptyString } from "../../core/validation/input.js";
import { expectPositiveInteger, expectPositiveNumber, rejectUnknown } from "../../core/validation/input.js";
import type { ProtocolConfiguration } from "../../config/profile-schema.js";
import type { PhaseTimeoutOverrides } from "./contracts/task.js";

export type HarnessOptions = PhaseTimeoutOverrides & {
  agentMcpServers?: Servers;
  scoreAfterSolveTimeout?: boolean;
  includeTaskAnswer?: boolean;
};

/** The public document and the wire require whole seconds. Internal execution can use a smaller budget. */
export function harnessOptions(input: Record<string, unknown> = {}, wholeSeconds = false): HarnessOptions {
  rejectUnknown(
    input,
    [
      "solveTimeoutSeconds",
      "verifyTimeoutSeconds",
      "scoreAfterSolveTimeout",
      "includeTaskAnswer",
      "agentMcpServers",
    ],
    "evaluation",
  );
  const options: HarnessOptions = {};
  if (input.agentMcpServers !== undefined) options.agentMcpServers = parseServers(input.agentMcpServers);
  const positive = wholeSeconds ? expectPositiveInteger : expectPositiveNumber;
  for (const name of ["solveTimeoutSeconds", "verifyTimeoutSeconds"] as const)
    if (input[name] !== undefined) options[name] = positive(input[name], "evaluation." + name);
  for (const name of ["scoreAfterSolveTimeout", "includeTaskAnswer"] as const) {
    const value = input[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new TypeError("evaluation." + name + " must be a boolean");
    if (name !== "includeTaskAnswer" || value) options[name] = value;
  }
  return options;
}

export const harnessConfiguration: Pick<ProtocolConfiguration, "normalize" | "validateOptions" | "resolveReferences" | "exportDocument"> =
  {
    async resolveReferences({ evaluation }, context) {
      const origins: Record<string, string> = {};
      if (!evaluation.solver || typeof evaluation.solver !== "object") return origins;
      const solver = expectRecord(evaluation.solver, "solver");
      // A registered third-party component owns its entire configuration.
      if (!solver.config || typeof solver.name !== "string" || !solverNames.includes(solver.name)) return origins;
      const config = expectRecord(solver.config, "solver.config");
      if (config.runtime && typeof config.runtime === "object") {
        const commit = await resolveRuntimeProject(expectRecord(config.runtime, "runtime"), context.signal, context.network);
        if (commit) origins["solver.runtime.repository"] = commit;
      }
      if (config.capabilities === undefined && config.resources === undefined) return origins;
      const name = expectNonEmptyString(solver.name, "solver.name");
      normalizeCapabilities(name, config);
      if (config.resources === undefined) return origins;
      const resources = expectRecord(config.resources, "resources");
      const expand = (v: unknown): unknown =>
        typeof v === "string" ? context.expand(v, "resources") : Array.isArray(v) ? v.map(expand) : v;
      const fixed = name === "simpleagent" ? ["settings", "webSearchTools", "webFetchTools"] : [];
      const retained = Object.fromEntries(Object.entries(resources).filter(([key]) => fixed.includes(key)));
      if (Object.keys(retained).length === Object.keys(resources).length) return origins;
      // Doctor reports a missing plain directory on the submitting host. Validate
      // every existing root here, retaining its experiment-relative spelling.
      const plain = typeof resources.path === "string" &&
        Object.keys(retained).length + 1 === Object.keys(resources).length
        ? context.expand(resources.path, "resources") : undefined;
      const root = plain && resolve(dirname(context.path), plain);
      if (root) {
        try { await lstat(root); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return origins;
          throw error;
        }
      }
      const result = await resolveSolverResources(
        name,
        Object.fromEntries(Object.entries(resources).filter(([key]) => !fixed.includes(key))
          .map(([k, v]) => [k, k === "mcpServers" || k === "activation" ? v : expand(v)])),
        dirname(context.path),
        config,
        context.signal,
        context.network,
      );
      if (result.path) retained.path = result.path === root ? plain : result.path;
      if (Object.keys(retained).length) config.resources = retained;
      else delete config.resources;
      if (result.servers) {
        if (config.agentMcpServers !== undefined) throw new TypeError("Duplicate MCP configuration");
        config.agentMcpServers = result.servers;
      }
      for (const [key, enabled] of Object.entries(result.selections ?? {}))
        origins["solver.activation." + key] = enabled ? "enabled" : "disabled";
      for (const [key, sha] of Object.entries(result.commits)) origins["solver.resources." + key] = sha;
      return origins;
    },
    normalize({ evaluation }) {
      const { solver, verifier, ...fields } = evaluation;
      // Only the normalized protocol options carry the resource servers to workers.
      if ("agentMcpServers" in fields) throw new TypeError("Declare MCP servers under solver.config.resources");
      const options = harnessOptions(fields, true);
      if (solver && typeof solver === "object") {
        const selection = expectRecord(solver, "solver");
        if (selection.config && typeof selection.name === "string" && solverNames.includes(selection.name)) {
          const config = expectRecord(selection.config, "solver.config");
          normalizeCapabilities(selection.name, config);
          if (config.agentMcpServers !== undefined) {
            if (config.mcp === "disabled") throw new TypeError("MCP disabled");
            options.agentMcpServers = parseServers(config.agentMcpServers, selection.name);
            delete config.agentMcpServers;
          }
        }
      }
      return {
        components: { ...(solver === undefined ? {} : { solver }), ...(verifier === undefined ? {} : { verifier }) },
        ...(Object.keys(options).length && { protocolOptions: options }),
      };
    },
    exportDocument(document) {
      const evaluation = expectRecord(document.evaluation, "evaluation");
      if (evaluation.agentMcpServers === undefined) return;
      const solver = expectRecord(evaluation.solver, "evaluation.solver");
      const config = expectRecord(solver.config, "evaluation.solver.config");
      config.resources = {
        ...expectRecord(config.resources ?? {}, "solver.config.resources"),
        mcpServers: evaluation.agentMcpServers,
      };
      delete evaluation.agentMcpServers;
    },
    validateOptions(options) {
      harnessOptions(options, true);
    },
  };

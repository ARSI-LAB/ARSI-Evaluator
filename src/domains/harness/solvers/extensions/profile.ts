import { SOLVER_TOOL_FIELDS } from "../../../../runtimes/shared/solver-tool-policy.js";
import type { NativeAdapter } from "../../../../runtimes/shared/runtime-adapter.js";

type RuntimeFacts = Record<string, import("../../../../core/contracts/task.js").JsonValue>;

/** Installations that embed the resource tree publish separate source and recipe digests. */
export function omitBundledResources(fixed: RuntimeFacts) {
  if (fixed.runtimeRecipeContent && fixed.runtimeSourceContent) delete fixed.runtimeContent;
}

export interface ExtensionProfile {
  normalizeRuntimeIdentity?(fixed: RuntimeFacts): void;
  name: string;
  tree?: string;
  packagedFiles?: string[];
  includeDefaultsInLists?: boolean;
  instructionPrefix?: string;
  configRole?: string;
  extraRoles?: { role: string; pattern: string; format: string }[];
  activation?: false;
  validateDirectory?(input: {
    role: string; kind: string; prefix: string; files: readonly { path: string; data: string }[];
  }): void;
  inspect?: import("../../../../runtimes/shared/resource-tree.mjs").InspectResources;
  /** File names accepted in an explicit resource snapshot. */
  instructions?: string[];
  agentFormat?: "toml" | "markdown";
  loader?:
    | "marketplace"
    | "directory"
    | "local-install"
    | "module"
    | "extension"
    | "installed-index"
    | "local-directory"
    | "environment";
  manifests?: string[];
  groups?: string[];
  aliases?: Record<string, string>;
  nativeConfig?: string;
  controls?: string[];
  shell?: boolean;
  namedTools?: boolean;
  mcp?: string[];
  patchedRuntime?: Pick<NativeAdapter, "requiresPatch" | "version">;
  policyRuntime?: { version: string; when: "explicit-policy" | "local-tools"; environment?: "docker"; network?: "model-api" };
  requires?: string;
}

export function describe(profile: ExtensionProfile) {
  const { name, tree, loader, aliases = {}, nativeConfig } = profile;
  const mcpTransports = [...(profile.mcp ?? ["http"])];
  const groups = [...(profile.groups ?? ["skills", "plugins"])];
  if (profile.agentFormat) groups.push("subagents");
  if (profile.instructions) groups.push("instructions");
  const controls = [...(profile.controls ?? SOLVER_TOOL_FIELDS)];
  if (profile.shell) controls.push("shell");
  return {
    name,
    controls,
    namedTools: profile.namedTools ?? false,
    mcpTransports,
    snapshot: !!loader,
    instructions: [...(profile.instructions ?? [])],
    agentFormat: profile.agentFormat ?? null,
    resourceTree: tree ?? null,
    pluginLoader: loader ?? (groups.includes("plugins") || aliases.plugins ? tree : undefined) ?? null,
    manifests: [...(profile.manifests ?? [])],
    requires: profile.requires ?? null,
    aliases: { ...aliases },
    activation: profile.activation === false ? [] : [
      ...groups,
      ...Object.keys(aliases),
      ...(mcpTransports.length ? ["mcpServers"] : []),
    ],
    resources: [
      ...groups,
      ...Object.keys(aliases),
      ...(nativeConfig ? ["nativeConfig"] : []),
      ...(mcpTransports.length ? ["mcpServers"] : []),
    ],
    nativeConfig: nativeConfig ?? null,
    // This is the configuration contract. Runtime checks and execution evidence
    // remain necessary even for a CLI that accepts all declared controls.
    scope: "declaration" as const,
    patchRequired: [...(profile.patchedRuntime?.requiresPatch ?? [])],
    patchVersion: profile.patchedRuntime?.version ?? null,
    policyRuntime: profile.policyRuntime ? { ...profile.policyRuntime } : null,
  };
}

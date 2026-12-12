import type { ContainerPlatform, RuntimeLocation } from "../../core/contracts/environment.js";

export const PINNED_NODE_IMAGE =
  "node:24.22.1-bookworm-slim";
export const PINNED_NODE_VERSION = PINNED_NODE_IMAGE.slice("node:".length, PINNED_NODE_IMAGE.indexOf("-"));
export const DOCKER_PLATFORM = "linux/amd64";
export const EVALUATOR_NODE_EXECUTABLE = "/usr/local/bin/node";
export const PROCESS_HELPER = "/opt/evaluator/docker-process.mjs";

export type DockerCommand = (
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: Uint8Array | null; signal?: AbortSignal; maxBuffer?: number;
    onOutput?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void },
) => Promise<{ stdout: string; stderr: string }>;

export type PreparedRuntimeImage = {
  image: string;
  digest: string;
  baseDigest: string;
  installation?: RuntimeLocation;
  runtimes: { name: string; version: string; executable: string }[];
};

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectRecord, expectNonEmptyString, expectPositiveInteger, rejectUnknown } from "../core/validation/input.js";

const LOCAL_JOBS_ENDPOINT = "https://localhost:9443";
// Compose bind sources and Jobs client credentials must share a single location.
export function localRayStateDirectory(
  root = fileURLToPath(new URL("../../", import.meta.url)),
  override = process.env.EVALUATOR_RAY_STATE_DIR,
): string {
  if (override) {
    if (!isAbsolute(override)) throw new TypeError("EVALUATOR_RAY_STATE_DIR must be an absolute path");
    return override;
  }
  if (existsSync(join(root, "src/cli.ts"))) return join(root, ".scratch/ray-smoke");
  if (existsSync(join(root, "../install-manifest.json"))) return join(root, "../../ray-local");
  return join(homedir(), ".arsi-evaluator/ray-local");
}

export type JobsConfig = {
  transport: "jobs";
  endpoint: string;
  caFile: string;
  tokenEnv: string;
  concurrency?: number;
  nodes?: number;
  managedLocal?: boolean;
};
export function parseJobsConfig(value: unknown): JobsConfig {
  const c = expectRecord(value, "Ray Jobs config");
  rejectUnknown(c, ["transport", "endpoint", "caFile", "tokenEnv", "concurrency", "nodes", "managedLocal"], "Ray Jobs config");
  if (c.transport !== undefined && c.transport !== "jobs") throw new TypeError("Ray Jobs transport must be jobs");
  const endpoint = expectNonEmptyString(c.endpoint ?? LOCAL_JOBS_ENDPOINT, "Ray Jobs endpoint");
  const u = new URL(endpoint);
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash)
    throw new TypeError("Ray Jobs endpoint must be an HTTPS origin");
  const tokenEnv = expectNonEmptyString(c.tokenEnv ?? "EVALUATOR_JOBS_TOKEN", "Jobs tokenEnv");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) throw new TypeError("Invalid Jobs tokenEnv");
  if (c.managedLocal !== undefined && typeof c.managedLocal !== "boolean")
    throw new TypeError("Jobs managedLocal must be a boolean");
  if (c.managedLocal && u.origin !== LOCAL_JOBS_ENDPOINT)
    throw new TypeError("Jobs managedLocal requires https://localhost:9443");
  return {
    transport: "jobs",
    endpoint: u.origin,
    caFile: expectNonEmptyString(
      c.caFile ?? (u.origin === LOCAL_JOBS_ENDPOINT ? join(localRayStateDirectory(), "security/cert.pem") : undefined),
      "Jobs caFile",
    ),
    tokenEnv,
    ...(c.nodes === undefined ? {} : { nodes: expectPositiveInteger(c.nodes, "Jobs nodes") }),
    ...(c.concurrency === undefined ? {} : { concurrency: expectPositiveInteger(c.concurrency, "Jobs concurrency") }),
    ...(c.managedLocal === undefined ? {} : { managedLocal: c.managedLocal }),
  };
}

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstat, mkdir, readdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import type { AttemptKey } from "../contracts/result.js";
import type { RecoveryProvider, RecoveryReceipt, RecoveryRecord, ResourceOwnership, ResourceScope } from "../contracts/resources.js";
import { EvaluatorError } from "../errors/evaluator-error.js";

const current = new AsyncLocalStorage<{ key: AttemptKey; directory: string }>();
const nodeRoot = () => join(homedir(), ".arsi-evaluator", "resource-state");
export function identityDigest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function digest(key: AttemptKey) { return identityDigest(JSON.stringify([key.runId, key.unitId, key.attemptId])); }
function missing(error: unknown) { return error instanceof Error && "code" in error && error.code === "ENOENT"; }

async function checkDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw new Error("Unsafe resource journal");
}

export function withJournal<T>(key: AttemptKey, work: () => Promise<T>, root = nodeRoot()) {
  return current.run({ key: Object.freeze({ ...key }), directory: join(root, digest(key)) }, work);
}

function validate(receipt: RecoveryReceipt) {
  if (typeof receipt.provider !== "string" || typeof receipt.targetDigest !== "string" || typeof receipt.operationId !== "string" ||
      !/^[a-z][a-z0-9-]{0,62}$/u.test(receipt.provider) || !/^[a-f0-9]{64}$/u.test(receipt.targetDigest) ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(receipt.operationId)) throw new TypeError("Invalid recovery receipt");
}

export async function trackResource(receipt: RecoveryReceipt, scope: ResourceScope, ownership: ResourceOwnership) {
  if (ownership === "borrowed") throw new Error("Borrowed resources cannot be reclaimed");
  validate(receipt);
  const node = current.getStore();
  if (!node) return;
  const { directory, key } = node;
  const record: RecoveryRecord = { schemaVersion: 1, scope, ownership, resourceId: randomUUID(), owner: key,
    provider: receipt.provider, operationId: receipt.operationId, targetDigest: receipt.targetDigest };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkDirectory(join(directory, ".."));
  await checkDirectory(directory);
  const path = join(directory, record.resourceId + ".json");
  await writeFile(path, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
  return { identity: record, async finish() { await unlink(path); } };
}

export async function retireJournal(key: AttemptKey, root = nodeRoot()) {
  try { await rmdir(join(root, digest(key))); }
  catch (error) {
    if (!missing(error) && !(error instanceof Error && "code" in error && ["ENOTEMPTY", "EEXIST"].includes(String(error.code)))) throw error;
  }
}

/** Only providers on the execution node can reconstruct a target. Never trust a path from a result. */
export async function recoverResources(keys: readonly AttemptKey[], providers: RecoveryProvider[], signal: AbortSignal, root = nodeRoot()) {
  const recovered = new Set<AttemptKey>();
  for (const key of keys) {
    signal.throwIfAborted();
    const directory = join(root, digest(key));
    try { await checkDirectory(root); await checkDirectory(directory); } catch (error) { if (missing(error)) continue; throw error; }
    const records: RecoveryRecord[] = [];
    for (const file of await readdir(directory)) {
      const path = join(directory, file);
      const info = await lstat(path);
      if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) || info.nlink !== 1 || info.size > 16384 || !/^[a-f0-9-]{36}\.json$/u.test(file))
        throw new Error("Unsafe resource record");
      const record: RecoveryRecord = JSON.parse(await readFile(path, "utf8"));
      if (!record || typeof record !== "object" || !record.owner ||
          Object.keys(record).some(k => !["schemaVersion", "scope", "ownership", "resourceId", "owner", "provider", "targetDigest", "operationId"].includes(k)) ||
          record.schemaVersion !== 1 || digest(record.owner) !== digest(key) || file !== record.resourceId + ".json" ||
          !["owned", "operation"].includes(record.ownership) || !["stage", "attempt", "worker", "run"].includes(record.scope))
        throw new Error("Invalid resource identity");
      validate(record);
      records.push(record);
    }
    // An unresolved process or operation must retain its workspace.
    for (const record of records.sort((a, b) => Number(a.provider === "workspace") - Number(b.provider === "workspace"))) {
      signal.throwIfAborted();
      let confirmed = false;
      for (const provider of providers) {
        const status = await provider.recoverResource?.(record, signal);
        if (!status || status === "unhandled") continue;
        confirmed = status === "confirmed";
        break;
      }
      if (!confirmed) throw new EvaluatorError("CLEANUP_FAILED", "Cannot confirm " + record.provider + " " + record.resourceId);
      await unlink(join(directory, record.resourceId + ".json"));
    }
    if (records.length) recovered.add(key);
    await retireJournal(key, root);
  }
  return recovered;
}

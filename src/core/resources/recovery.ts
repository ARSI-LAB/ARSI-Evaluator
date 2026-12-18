import type { RunComponents } from "../contracts/components.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import type { AttemptKey, RecoveryProof, RunManifest } from "../contracts/result.js";
import type { RecoveryProvider, RecoveryReceipt, RecoveryRecord, ResourceOwnership, ResourceScope } from "../contracts/resources.js";
import { EvaluatorError } from "../errors/evaluator-error.js";

const current = new AsyncLocalStorage<{ key: AttemptKey; directory: string }>();
const nodeRoot = () => join(homedir(), ".arsi-evaluator", "resource-state");
export function identityDigest(value: string) { return createHash("sha256").update(value).digest("hex"); }
export function recoveryKey(key: AttemptKey) { return identityDigest(JSON.stringify([key.runId, key.unitId, key.attemptId])); }
function missing(error: unknown) { return error instanceof Error && "code" in error && error.code === "ENOENT"; }

async function checkDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw new Error("Unsafe resource journal");
}

export function withJournal<T>(key: AttemptKey, work: () => Promise<T>, root = nodeRoot()) {
  return current.run({ key: Object.freeze({ ...key }), directory: join(root, recoveryKey(key)) }, work);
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
  try { await rmdir(join(root, recoveryKey(key))); }
  catch (error) {
    if (!missing(error) && !(error instanceof Error && "code" in error && ["ENOTEMPTY", "EEXIST"].includes(String(error.code)))) throw error;
  }
}

/** Only providers on the execution node can reconstruct a target. Never trust a path from a result. */
export async function prepareRecovery(keys: readonly AttemptKey[], providers: RecoveryProvider[], signal: AbortSignal, root = nodeRoot()) {
  const proofs = new Map<AttemptKey, RecoveryProof>();
  const receipts: string[] = [];
  for (const key of keys) {
    signal.throwIfAborted();
    const directory = join(root, recoveryKey(key));
    try { await checkDirectory(root); await checkDirectory(directory); } catch (error) { if (missing(error)) continue; throw error; }
    const records: RecoveryRecord[] = [];
    const confirmedFiles = new Set<string>();
    const identities = new Set<string>();
    for (const file of await readdir(directory)) {
      const path = join(directory, file);
      const info = await lstat(path);
      if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) || info.nlink !== 1 || info.size > 16384 || !/^[a-f0-9-]{36}\.(json|confirmed)$/u.test(file))
        throw new Error("Unsafe resource record");
      const record: RecoveryRecord = JSON.parse(await readFile(path, "utf8"));
      if (!record || typeof record !== "object" || !record.owner ||
          Object.keys(record).some(k => !["schemaVersion", "scope", "ownership", "resourceId", "owner", "provider", "targetDigest", "operationId"].includes(k)) ||
          record.schemaVersion !== 1 || recoveryKey(record.owner) !== recoveryKey(key) || file.split(".")[0] !== record.resourceId ||
          !["owned", "operation"].includes(record.ownership) || !["stage", "attempt", "worker", "run"].includes(record.scope))
        throw new Error("Invalid resource identity");
      validate(record);
      if (identities.has(record.resourceId)) throw new Error("Duplicate recovery receipt");
      identities.add(record.resourceId);
      if (file.endsWith(".confirmed")) confirmedFiles.add(record.resourceId);
      records.push(record);
    }
    // An unresolved process or operation must retain its workspace.
    for (const record of records.sort((a, b) => Number(a.provider === "workspace") - Number(b.provider === "workspace"))) {
      signal.throwIfAborted();
      const marker = join(directory, record.resourceId + ".confirmed");
      receipts.push(marker);
      if (confirmedFiles.has(record.resourceId)) continue;
      let confirmed = false;
      for (const provider of providers) {
        const status = await provider.recoverResource?.(record, signal);
        if (!status || status === "unhandled") continue;
        confirmed = status === "confirmed";
        break;
      }
      if (!confirmed) throw new EvaluatorError("CLEANUP_FAILED", "Cannot confirm " + record.provider + " " + record.resourceId);
      // Keep the exact identity until the run manifest acknowledges this recovery.
      await rename(join(directory, record.resourceId + ".json"), marker);
    }
    if (records.length) proofs.set(key, {
      key, providers: [...new Set(records.map(record => record.provider))],
      resources: records.map(({ provider, resourceId, targetDigest }) => ({ provider, resourceId, targetDigest })),
    });
  }
  return { proofs, async retire() {
    for (const path of receipts) await unlink(path).catch(error => { if (!missing(error)) throw error; });
    for (const key of keys) await retireJournal(key, root);
  } };
}

export function acknowledgedRecoveries(run: RunManifest | null, remote: boolean) {
  const owners = new Map(run?.remoteAttempts?.map(owner => [recoveryKey(owner.key), owner]));
  const acknowledged = new Map<string, RecoveryProof>();
  for (const event of run?.resourceRecoveries ?? []) {
    const attempts = new Set(event.attempts.map(recoveryKey));
    for (const id of attempts) acknowledged.delete(id);
    if (event.status !== "confirmed") continue;
    for (const proof of event.proofs ?? []) {
      const id = recoveryKey(proof.key);
      const owner = owners.get(id);
      if (remote && (!owner?.nodeId || owner.nodeId !== proof.nodeId || owner.hostname !== proof.hostname)) continue;
      if (attempts.has(id) && proof.providers.length && proof.resources.every(r =>
        proof.providers.includes(r.provider) && /^[a-f0-9-]{36}$/u.test(r.resourceId) && /^[a-f0-9]{64}$/u.test(r.targetDigest)))
        acknowledged.set(id, proof);
    }
  }
  return acknowledged;
}

/** A crash after the manifest write can leave acknowledged markers on disk.
 * Retire only exact matches. Any new receipt needs fresh provider confirmation. */
export async function hasPendingResources(proof: RecoveryProof, root = nodeRoot()) {
  const directory = join(root, recoveryKey(proof.key));
  try {
    await checkDirectory(root);
    await checkDirectory(directory);
  } catch (error) { if (missing(error)) return false; throw error; }
  const resources = new Map(proof.resources.map(resource => [resource.resourceId + ".confirmed", resource]));
  for (const file of await readdir(directory)) {
    const known = resources.get(file);
    if (!known) return true;
    const path = join(directory, file);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw new Error("Unsafe confirmation marker");
    const record: RecoveryRecord = JSON.parse(await readFile(path, "utf8"));
    if (record.schemaVersion !== 1 || recoveryKey(record.owner) !== recoveryKey(proof.key) ||
        record.provider !== known.provider || record.resourceId !== known.resourceId || record.targetDigest !== known.targetDigest)
      throw new Error("Resource confirmation differs from the run manifest");
    await unlink(path);
  }
  await retireJournal(proof.key, root);
  return false;
}

/** Execute on the owner node. A missing journal is never an acknowledgement. */
export async function recoverOnNode(keys: AttemptKey[], components: RunComponents, signal: AbortSignal, required: Set<AttemptKey>, environmentName: string) {
  const { environment, executor, protocol, benchmark } = components;
  const journal = await prepareRecovery(keys, [environment, ...(executor ? [executor] : [])], signal);
  if (environment.recoverAttempts) await environment.recoverAttempts(keys, signal);
  else if ([...required].some(key => !journal.proofs.has(key)))
    throw new EvaluatorError("CLEANUP_FAILED", "The environment cannot confirm recovery of previous resources");
  await protocol.recover?.(benchmark, keys, signal, required.size > 0);
  signal.throwIfAborted();
  const proofs = keys.map(key => {
    const proof: RecoveryProof = journal.proofs.get(key) ?? { key, providers: [], resources: [] };
    if (environment.recoverAttempts) proof.providers.push("environment/" + environmentName);
    if (protocol.recover) proof.providers.push("protocol/" + components.protocolIdentity.name);
    return proof;
  });
  return { proofs, retire: journal.retire };
}

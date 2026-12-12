import { rollbackRegistration } from "./registration.mjs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const directory = path => {
  if (!lstatSync(path).isDirectory()) throw Error("Expected an owned directory: " + path);
};
const remove = path => {
  if (!existsSync(path)) return;
  directory(path);
  rmSync(path, { recursive: true, maxRetries: 3 });
};
function active(owner) {
  if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0)
    throw Error("Cannot establish installer/session owner. Inspect the lock before retrying.");
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function checkSessions(root) {
  for (const file of readdirSync(root).filter(name => /^\.cli-[0-9a-f-]{36}$/.test(name))) {
    const path = join(root, file);
    if (active(json(path))) throw Error("Evaluator is running. Finish active sessions before replacing it.");
    rmSync(path, { force: true });
  }
}

function owned(path) {
  directory(path);
  const manifest = json(join(path, "install-manifest.json"));
  if (manifest.owner !== "arsi-evaluator" || manifest.schemaVersion !== 1)
    throw Error("Refusing to replace an unmanaged installation at " + path);
}

// Earlier builds wrote runs inside app. Move the whole tree only after
// commit so rollback keeps the original paths. Recovery can retry this step.
function preserveLegacyResults(backup, root) {
  const app = join(backup, "app");
  const results = join(app, "results");
  const stat = path => lstatSync(path, { throwIfNoEntry: false });
  if (!stat(app)?.isDirectory() || !stat(results)?.isDirectory()) return;
  let target = join(root, "results");
  for (let index = 1; stat(target); index++) {
    target = join(root, index === 1 ? "results-recovered" : "results-recovered-" + index);
  }
  renameSync(results, target);
  console.warn("Preserved previous evaluation results in " + target);
}

// Journal and installation share a filesystem. A durable committed record is
// the only point after which recovery may discard the previous installation.
export async function transact(root, { build, verify, uninstall = false, register = () => {}, expectedManifest }) {
  const lock = join(root, ".install-lock");
  const journal = join(root, ".install-transaction.json");
  const live = join(root, "installation");
  const owner = join(lock, "owner.json");
  let claim;
  try { mkdirSync(lock); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    directory(lock);
    const previous = json(owner);
    if (active(previous)) throw Error("Another Evaluator installer is active");
    // Only one contender may recover a dead owner.
    claim = join(lock, "recover-" + previous.pid);
    mkdirSync(claim);
    if (json(owner).id !== previous.id) throw Error("Installation lock changed");
  }
  const id = randomUUID();
  writeFileSync(owner, JSON.stringify({ id, host: hostname(), pid: process.pid }));
  if (claim) rmSync(claim, { recursive: true });
  const record = state => {
    const file = join(lock, "next.json");
    writeFileSync(file, JSON.stringify(state), { flush: true });
    renameSync(file, journal);
  };
  function paths(state) {
    if (state.owner !== "arsi-evaluator" || !/^[a-f0-9-]{36}$/.test(state.id))
      throw Error("Invalid installation journal");
    return { stage: join(root, ".install-staging-" + state.id), backup: join(root, ".install-backup-" + state.id) };
  }
  async function recover(retry) {
    if (!existsSync(journal)) return;
    const state = json(journal);
    const { stage, backup } = paths(state);
    if (state.phase !== "committed" && rollbackRegistration(root, stage)) retry = false;
    if (state.phase === "switching") {
      if (existsSync(backup) || !existsSync(join(stage, "candidate"))) checkSessions(root);
      if (existsSync(live) && !existsSync(join(stage, "candidate")) && !state.uninstall) {
        owned(live);
        if (retry) {
          try { await verify(live); await register(false, stage); state.phase = "committed"; }
          catch (error) {
            rollbackRegistration(root, stage);
            console.error("Interrupted installation failed verification or registration:", error.message);
          }
        }
        if (state.phase !== "committed") renameSync(live, join(stage, "candidate"));
        else record(state);
      }
      if (state.phase !== "committed" && existsSync(backup)) {
        owned(backup);
        renameSync(backup, live);
      }
    }
    if (existsSync(backup)) {
      if (state.phase !== "committed") throw Error("Unexpected installation backup");
      owned(backup);
      preserveLegacyResults(backup, root);
      remove(backup);
    }
    remove(stage);
    rmSync(journal);
  }
  try {
    await recover(true);
    const state = { id, owner: "arsi-evaluator", phase: "building", uninstall };
    const { stage, backup } = paths(state);
    if (existsSync(live)) owned(live);
    if (uninstall && !existsSync(live)) throw Error("No managed installation");
    if (uninstall && expectedManifest !== undefined && readFileSync(join(live, "install-manifest.json"), "utf8") !== expectedManifest)
      throw Error("The installation changed during confirmation. Retry uninstall.");
    record(state);
    mkdirSync(stage, { mode: 0o700 });
    const candidate = join(stage, "candidate");
    if (!uninstall) {
      if (await build(stage, candidate, live) === false) {
        await register(false, stage);
        state.phase = "committed";
        record(state);
        return;
      }
      owned(candidate);
      await verify(candidate);
    }
    state.phase = "switching";
    record(state);
    checkSessions(root);
    if (existsSync(live)) renameSync(live, backup);
    if (!uninstall) {
      renameSync(candidate, live);
      await verify(live);
    }
    await register(uninstall, stage);
    state.phase = "committed";
    record(state);
  } finally {
    try { await recover(false); }
    finally { remove(lock); }
  }
}

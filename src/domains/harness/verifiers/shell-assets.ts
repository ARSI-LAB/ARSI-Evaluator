import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, link, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { PluginFactoryContext } from "../../../core/contracts/plugin.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { expectRecord, expectNonEmptyString, rejectUnknown } from "../../../core/validation/input.js";
import type { VerificationRuntime } from "../contracts/verification-runtime.js";
import type { Verifier, VerificationEvidence } from "../contracts/verifier.js";

type CacheLink = { path: string; target: string };
function safeCachePath(path: string) {
  return path.length <= 256 && path.split("/").every(part =>
    /^[A-Za-z0-9_@+.-]+$/u.test(part) && part !== ".." && part !== ".");
}

function parseLinks(value: unknown): CacheLink[] {
  const entries = Object.entries(expectRecord(value ?? {}, "asset.links"));
  if (entries.length > 128) throw new TypeError("Too many private cache links");
  const links = entries.map(([path, target]) => {
    if (typeof target !== "string" || !safeCachePath(path) || !safeCachePath(target))
      throw new TypeError("Invalid relative cache link");
    return { path, target };
  });
  for (const { path, target } of links) {
    if (links.some(l => path.startsWith(l.path + "/") || target === l.path ||
        target.startsWith(l.path + "/") || l.path.startsWith(target + "/")))
      throw new TypeError("Overlapping cache links");
  }
  return links;
}

export type Asset = {
  links: CacheLink[];
  requiredFiles?: string[];
  kind: "dependency" | "dataset"; name: string; source: string; revision: string;
  cache: string; sha256: string; download: boolean;
};
export type ShellPlan = { unitIds: string[]; assets: Asset[]; env: Record<string, string>; requireCtrf: boolean };
export type ShellConfig = { plans?: ShellPlan[] };
export const assetRoot = "/tests/.verifier-cache";
type Context = Pick<PluginFactoryContext, "resolvePath" | "network">;

function parseAsset(value: unknown): Asset {
  const a = expectRecord(value, "asset");
  rejectUnknown(a, ["name", "kind", "source", "revision", "cache", "sha256", "download", "links", "requiredFiles"], "asset");
  const source = expectNonEmptyString(a.source, "asset.source");
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new TypeError("Use an HTTPS dependency URL without credentials or query parameters");
  const name = expectNonEmptyString(a.name, "asset.name");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(name)) throw new TypeError("Invalid asset name");
  if (a.kind !== "dependency" && a.kind !== "dataset") throw new TypeError("Invalid asset kind");
  if (typeof a.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(a.sha256)) throw new TypeError("Invalid asset digest");
  if (a.download !== undefined && typeof a.download !== "boolean") throw new TypeError("Invalid asset download");
  const links = parseLinks(a.links);
  if (a.download && links.length) throw new TypeError("Cache links require a local tree");
  const files = a.requiredFiles;
  if (files !== undefined && (a.download || !Array.isArray(files) || !files.length || files.length > 128 ||
      new Set(files).size !== files.length || files.some(f => typeof f !== "string" || !safeCachePath(f))))
    throw new TypeError("requiredFiles must list distinct relative files in a local cache tree");
  return { name, kind: a.kind, links, source, sha256: a.sha256, download: a.download === true,
    ...(Array.isArray(files) && { requiredFiles: files.map(f => expectNonEmptyString(f, "asset.requiredFiles")) }),
    cache: expectNonEmptyString(a.cache, "asset.cache"), revision: expectNonEmptyString(a.revision, "asset.revision") };
}

export function parseShellVerifierConfig(value: unknown): ShellConfig {
  const config = expectRecord(value, "harbor-shell");
  rejectUnknown(config, ["plans"], "harbor-shell");
  if (config.plans === undefined) return {};
  if (!Array.isArray(config.plans) || !config.plans.length) throw new TypeError("Expected non-empty verifier plans");
  const selected = new Set<string>();
  return { plans: config.plans.map(item => {
    const plan = expectRecord(item, "verifier plan");
    rejectUnknown(plan, ["unitIds", "assets", "env", "requireCtrf"], "verifier plan");
    if (!Array.isArray(plan.unitIds) || !plan.unitIds.length) throw new TypeError("Missing verifier unitIds");
    const unitIds = plan.unitIds.map(value => {
      const id = expectNonEmptyString(value, "unitId");
      if (selected.has(id)) throw new TypeError("Duplicate verifier unitId");
      selected.add(id);
      return id;
    });
    if (plan.assets !== undefined && !Array.isArray(plan.assets)) throw new TypeError("Invalid verifier assets");
    const assets = (plan.assets ?? []).map(parseAsset);
    if (new Set(assets.map(a => a.name)).size !== assets.length) throw new TypeError("Duplicate asset name");
    const env: Record<string, string> = {};
    const vars = expectRecord(plan.env ?? {}, "verifier cache environment");
    rejectUnknown(vars, ["GIT_CONFIG_GLOBAL", "HF_HOME", "UV_CACHE_DIR", "PIP_FIND_LINKS", "HF_HUB_OFFLINE", "HF_DATASETS_OFFLINE"], "verifier cache environment");
    for (const [key, raw] of Object.entries(vars)) {
      const path = expectNonEmptyString(raw, key);
      if (key.endsWith("_OFFLINE")) {
        if (path !== "1") throw new TypeError("Expected offline flag 1");
        env[key] = path;
      } else {
        const parts = path.split("/");
        if (!assets.some(a => a.name === parts[0]) || parts.some(p => !/^[\w.-]+$/u.test(p) || p === "." || p === ".."))
          throw new TypeError("Expected relative verifier asset path");
        env[key] = assetRoot + "/" + path;
      }
    }
    if (plan.requireCtrf !== undefined && typeof plan.requireCtrf !== "boolean") throw new TypeError("Invalid requireCtrf");
    return { unitIds, assets, env, requireCtrf: plan.requireCtrf === true };
  }) };
}

// A tree is a sorted stream of [relative POSIX path, content SHA-256] JSON lines.
// Reject symlinks, devices and empty caches before ever invoking docker cp.
export async function digestAsset(root: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  let count = 0;
  async function visit(relative: string): Promise<string | undefined> {
    signal.throwIfAborted();
    const path = join(root, relative);
    const info = await lstat(path);
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(relative ? relative + "/" + name : name);
      return;
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe asset entry");
    const file = createHash("sha256");
    for await (const bytes of createReadStream(path, { signal })) file.update(bytes);
    const digest = file.digest("hex");
    hash.update(JSON.stringify([relative, digest]) + "\n");
    count++;
    return digest;
  }
  const file = await visit("");
  if (!count) throw new Error("Empty verifier cache");
  return file ?? hash.digest("hex");
}

function failure(a: Asset, reason: string) {
  return new EvaluatorError(a.kind === "dataset" ? "VERIFIER_DATASET_UNAVAILABLE" : "VERIFIER_DEPENDENCY_FAILED",
    "Verifier " + a.kind + " " + a.name + ": " + reason);
}

async function check(a: Asset, ctx: Context, signal: AbortSignal, warmup: boolean) {
  const path = ctx.resolvePath(a.cache);
  const exists = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw failure(a, "cache inaccessible");
    return null;
  });
  if (!exists) {
    if (!warmup || !a.download) throw failure(a, "cache missing");
    if (!ctx.network) throw failure(a, "network access unavailable");
    await mkdir(dirname(path), { recursive: true });
    const temp = path + "." + randomUUID();
    try {
      const response = await ctx.network.fetch(ctx.network.sourceUrl(a.source), { signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw failure(a, "download HTTP " + response.status);
      }
      await pipeline(response.body, createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal });
      if (await digestAsset(temp, signal) !== a.sha256) throw failure(a, "download digest mismatch");
      await link(temp, path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof EvaluatorError) throw e;
      throw failure(a, "download or cache publication failed");
    } finally {
      await unlink(temp).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    }
  }
  const digest = await digestAsset(path, signal).catch(() => {
    signal.throwIfAborted();
    throw failure(a, "invalid or unreadable cache");
  });
  if (digest !== a.sha256) throw failure(a, "cache identity mismatch");
  for (const relative of a.requiredFiles ?? []) {
    signal.throwIfAborted();
    if (!(await lstat(join(path, relative)).catch(() => null))?.isFile())
      throw failure(a, "required file missing: " + relative);
  }
  // Materialize links in the private container only. Host symlinks are never followed.
  for (const entry of a.links) {
    signal.throwIfAborted();
    const destination = join(path, entry.path);
    const existing = await lstat(destination).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw failure(a, "invalid cache link destination");
      return null;
    });
    if (existing || !(await lstat(dirname(destination)).catch(() => null))?.isDirectory() ||
        !(await lstat(join(path, entry.target)).catch(() => null))?.isDirectory())
      throw failure(a, "missing or conflicting cache link");
  }
}

export function shellPlan(config: ShellConfig, value: JsonValue) {
  const id = expectRecord(expectRecord(value, "verification").descriptor, "descriptor").id;
  return config.plans?.find(p => typeof id === "string" && p.unitIds.includes(id));
}

export function shellRuntime(config: ShellConfig, ctx: Context, verifier: Verifier): VerificationRuntime<JsonValue, VerificationEvidence> {
  const identity = (task: JsonValue) => (shellPlan(config, task)?.assets ?? []).map(a => ({
    name: a.name, kind: a.kind, sha256: a.sha256, revision: a.revision,
    ...(a.requiredFiles && { requiredFiles: a.requiredFiles }),
    ...(a.links.length > 0 && { layoutDigest: createHash("sha256").update(JSON.stringify(a.links)).digest("hex") }),
    sourceDigest: createHash("sha256").update(a.source).digest("hex"),
  }));
  async function validate(task: JsonValue, signal: AbortSignal, warmup: boolean) {
    const plan = shellPlan(config, task);
    if (!plan) return;
    for (const asset of plan.assets) {
      await check(asset, ctx, signal, warmup);
      for (const [key, value] of Object.entries(plan.env)) {
        const prefix = assetRoot + "/" + asset.name;
        if (value !== prefix && !value.startsWith(prefix + "/")) continue;
        const path = join(ctx.resolvePath(asset.cache), value.slice(prefix.length));
        const info = await lstat(path).catch(() => null);
        if (key === "GIT_CONFIG_GLOBAL" ? !info?.isFile() : !info?.isDirectory())
          throw failure(asset, "required cache entry unavailable for " + key);
      }
    }
  }
  return {
    async materialize(task, signal) {
      await validate(task, signal, true);
      return identity(task);
    },
    async prepare(task, receipt, { signal }) {
      if (!isDeepStrictEqual(receipt, identity(task)))
        throw new EvaluatorError("VERIFIER_DEPENDENCY_FAILED", "Verifier dependency receipt mismatch");
      await validate(task, signal, false);
      return {
        metadata: receipt, async dispose() {},
        async verify(_, session, active) {
          if (!session) throw new Error("Shell verification requires an environment");
          return verifier.verify(task, session, active);
        },
      };
    },
    // All attempt-scoped copies belong to the private environment session.
    async recoverAttempts() {},
  };
}

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { pipeline } from "node:stream/promises";
import type { PublishedMetric } from "../../core/contracts/metrics.js";
import type { ReportBundle } from "../../core/contracts/reporter.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import { checkedPath } from "../../core/artifacts/artifacts.js";
import { resultIndex } from "../../core/results/result-index.js";

type Writer = (path: string, text: string) => Promise<void>;
type Publication = {
  schemaVersion: 1;
  snapshotDigest: string;
  revision: number;
  complete: boolean;
  rows: number;
  files: Record<string, string>;
};
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu;

async function hash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function optional(root: string, path: string) {
  try { return await readFile(await checkedPath(root, path), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function ensure(root: string, path: string) {
  let name = "";
  for (const part of path.split("/")) {
    name = name ? name + "/" + part : part;
    try { await mkdir(join(root, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await checkedPath(root, name);
  }
}

function validateMetric(file: PublishedMetric) {
  if (![file.category, file.group].every(part => typeof part === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(part) && !reserved.test(part)) ||
    !Number.isSafeInteger(file.version) || file.version < 1 || !file.provider ||
    !["complete", "partial", "disabled", "unavailable", "not-applicable"].includes(file.status) ||
    !["all-attempts", "selected-results"].includes(file.scope) || !Array.isArray(file.definitions) ||
    !file.definitions.length || file.definitions.some(item => !item.id || !item.unit || !item.population || !item.aggregation ||
      !Number.isSafeInteger(item.version) || item.version < 1 || (item.samples !== null && (!Number.isSafeInteger(item.samples) || item.samples < 0))))
    throw new Error("Invalid metric file or definition");
}

function documents(bundle: ReportBundle, revision: number, snapshot: ResultSnapshot) {
  const texts = new Map<string, string>();
  const ids = new Set<string>(), remaining = new Set(snapshot.run.units.map(u => u.id));
  function add(prefix: string, digest: string, markdown: string, metrics: PublishedMetric[], unitId?: string) {
    const identity = { schemaVersion: 1, snapshotDigest: digest, revision,
      ...(unitId ? { unitId, parentSnapshotDigest: bundle.snapshotDigest } : {}) };
    const files: Record<string, unknown> = {};
    for (const file of metrics) {
      validateMetric(file);
      const name = file.category + "/" + file.group;
      if (Object.hasOwn(files, name)) throw new Error("Duplicate metric file " + name);
      const path = file.data === null ? null : name + ".json";
      const { status, version, definitions, provider, scope, data, reason } = file;
      files[name] = { path, status, version, provider, definitions, scope, reason };
      if (path) texts.set(prefix + "metrics/" + path,
        serialize({ ...identity, version, definitions, status, reason, source: { provider, scope }, data }));
    }
    texts.set(prefix + "report.md", "<!-- snapshotDigest: " + digest + " -->\n<!-- revision: " + revision + " -->\n" +
      (unitId ? "<!-- parentSnapshotDigest: " + bundle.snapshotDigest + " -->\n" : "") + markdown + "\n");
    texts.set(prefix + "metrics/index.json", serialize({ ...identity, files }));
  }
  for (const doc of bundle.documents) {
    const id = doc.id.toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(id) || reserved.test(id) || ids.has(id) || !remaining.delete(doc.unitId) ||
      !/^[a-f0-9]{64}$/u.test(doc.snapshotDigest)) throw new Error("Unsafe or duplicate independent report target");
    ids.add(id);
    add("points/" + doc.id + "/", doc.snapshotDigest, doc.markdown, doc.files, doc.unitId);
  }
  if (bundle.markdown !== null) add("", bundle.snapshotDigest, bundle.markdown, bundle.files);
  return texts;
}

async function inspect(root: string) {
  const marker = await optional(root, "publication.json");
  if (!marker) return { reason: await optional(root, "report.md") === null ? null : "incomplete-publication" };
  let previous: Publication;
  try { previous = JSON.parse(marker); } catch { return { reason: "invalid-metadata" }; }
  if (previous?.schemaVersion !== 1 || !Number.isSafeInteger(previous.revision) || !previous.files ||
      !previous.files["results.jsonl"] || !previous.files["report.md"] || !previous.files["metrics/index.json"] || !previous.complete)
    return { reason: "incomplete-publication" };
  for (const [name, digest] of Object.entries(previous.files)) {
    if (!/^(?:results\.jsonl|(?:points\/[a-z0-9_-]+\/)?(?:report\.md|metrics\/(?:index|[a-z0-9-]+\/[a-z0-9-]+)\.json))$/iu.test(name))
      return { reason: "invalid-metadata" };
    try {
      if (await hash(await checkedPath(root, name)) !== digest) return { reason: "mixed-snapshots" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { reason: "incomplete-publication" };
      throw error;
    }
  }
  return { previous, reason: null };
}

export async function diagnosePublication(root: string, write: Writer) {
  const { reason } = await inspect(root);
  if (reason) await write(join(root, "report-recovery.json"), serialize({
    schemaVersion: 1, status: "detected", reason, detectedAt: new Date().toISOString(),
  }));
}

async function archive(root: string, source: string, name: string, state: Publication, write: Writer) {
  const dest = join(root, "reports", name);
  await ensure(root, "reports/" + name);
  const files = { ...state.files };
  for (const path of Object.keys(files)) {
    const from = await checkedPath(source, path);
    if (path.includes("/")) await ensure(dest, dirname(path).replaceAll("\\", "/"));
    if (path.endsWith(".md")) {
      const text = (await readFile(from, "utf8")).replace(/\]\(([^)]+)\)/gu, (match, link: string) => {
        if (/^(?:[a-z][a-z\d+.-]*:|[/#])/iu.test(link)) return match;
        const target = posix.normalize(posix.join(posix.dirname(path), link.replace(/[?#].*$/u, "")));
        return Object.hasOwn(files, target) ? match : "](../../" + link + ")";
      });
      await write(join(dest, path), text);
      files[path] = createHash("sha256").update(text).digest("hex");
    } else {
      const temp = join(dest, ".copy-" + randomUUID());
      await copyFile(from, temp);
      await rename(temp, join(dest, path));
    }
  }
  await write(join(dest, "publication.json"), serialize({ ...state, files }));
}

/** The writer lock covers staging, the digest check and publication. Readers verify the last marker. */
export async function publishReport(root: string, snapshot: ResultSnapshot, bundle: ReportBundle, write: Writer,
  evidence: ReadonlyMap<string, string>) {
  const { previous, reason } = await inspect(root);
  const recovery = reason ? { schemaVersion: 1, status: "detected", reason, targetDigest: snapshot.digest,
    detectedAt: new Date().toISOString() } : null;
  if (recovery) await write(join(root, "report-recovery.json"), serialize(recovery));
  const stage = await mkdtemp(join(root, ".publish-"));
  try {
    const revision = previous?.snapshotDigest === snapshot.digest && bundle.mode === "update"
      ? previous.revision : (previous?.revision ?? 0) + 1;
    const state: Publication = { schemaVersion: 1, snapshotDigest: snapshot.digest, revision,
      rows: snapshot.run.units.length, complete: false, files: {} };
    const index = join(stage, "results.jsonl");
    function* lines() {
      for (const row of resultIndex(snapshot, evidence)) yield JSON.stringify(row) + "\n";
    }
    await pipeline(lines(), createWriteStream(index, { flags: "wx", mode: 0o600 }));
    state.files["results.jsonl"] = await hash(index);
    let texts: Map<string, string>;
    try {
      texts = documents(bundle, revision, snapshot);
      for (const [name, text] of texts) {
        if (name.includes("/")) await ensure(stage, posix.dirname(name));
        await write(join(stage, name), text);
        state.files[name] = createHash("sha256").update(text).digest("hex");
      }
    } catch (error) {
      await write(join(root, "publication.json"), serialize(state));
      await rename(index, join(root, "results.jsonl"));
      throw error;
    }
    const current = await optional(root, "reports/current.json");
    let target: unknown = current && JSON.parse(current).directory;
    if (current && (typeof target !== "string" || !/^resume-[1-9]\d*$/u.test(target)))
      throw new Error("Invalid current report directory");
    if (bundle.mode === "resume") {
      await ensure(root, "reports");
      const names = await readdir(join(root, "reports"));
      if (!current && !names.includes("initial") && previous) await archive(root, root, "initial", previous, write);
      target = "resume-" + (Math.max(0, ...names.filter(n => /^resume-\d+$/u.test(n)).map(n => Number(n.slice(7)))) + 1);
    }
    await write(join(root, "publication.json"), serialize(state));
    await rename(index, join(root, "results.jsonl"));
    if (bundle.markdown === null) return;
    for (const name of texts.keys()) {
      if (name.includes("/")) await ensure(root, posix.dirname(name));
      await rename(join(stage, name), join(root, name));
    }
    state.complete = true;
    if (typeof target === "string" && target) {
      await archive(root, root, target, state, write);
      await write(join(root, "reports/current.json"), serialize({ directory: target }));
    }
    await write(join(root, "publication.json"), serialize(state));
    if (recovery) await write(join(root, "report-recovery.json"), serialize({ ...recovery, status: "repaired",
      rebuiltDigest: snapshot.digest, repairedAt: new Date().toISOString() }));
  } finally { await rm(stage, { recursive: true, force: true }); }
}

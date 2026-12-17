import { assertCodec, validateSnapshot } from "../../core/results/codec.js";
import type { ResultCodec } from "../../core/contracts/protocol.js";
import * as benchmarks from "../../plugins/benchmarks/index.js";
import { resolveRunStatus } from "../../core/results/unit-result-resolver.js";
import { Context, type Plugin } from "@deepseek-ai/cordis";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import type { Metrics, PublishedMetric } from "../../core/contracts/metrics.js";
import type { Reporter } from "../../core/contracts/reporter.js";
import type { RunStore } from "../../core/contracts/run-store.js";
import type { RunManifest } from "../../core/contracts/result.js";
import { expectRecord, parseSelection } from "../../core/validation/input.js";
import { bundledPluginPatchPath } from "../../infrastructure/provenance/package.js";
import { loadPluginModule } from "../plugins/load-module.js";
import { loadInstalledPlugin, readPluginCatalog } from "../plugins/catalog.js";
import { apply as registry } from "../plugins/registry.js";
import * as metricsPlugin from "../../plugins/metrics/index.js";
import * as reportersPlugin from "../../plugins/reporters/index.js";
import { aggregateMetrics } from "../../plugins/metrics/aggregate.js";
import { LocalRunStore } from "../../plugins/stores/local.js";
import { unitReportSnapshot } from "./snapshot.js";
import type { UnitReportDocument } from "../../core/contracts/reporter.js";

export async function saveReport(store: RunStore, metrics: Metrics[], reporter: Reporter, codec: ResultCodec, mode: "update" | "resume" = "update"): Promise<void> {
  const snapshot = await store.snapshot();
  validateSnapshot(snapshot, codec);
  const files: PublishedMetric[] = [];
  const documents: UnitReportDocument[] = [];
  let markdown: string;
  try {
    const values = await aggregateMetrics(snapshot, metrics, files);
    const targets = reporter.unitReports?.(structuredClone(snapshot), structuredClone(values)) ?? [];
    if (typeof store.saveReportBundle !== "function") throw new TypeError("RunStore must implement saveReportBundle()");
    const ids = new Set<string>(), units = new Set<string>();
    for (const target of targets) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(target.id) || ids.has(target.id.toLowerCase()) || units.has(target.unitId))
        throw new TypeError("Invalid or duplicate unit report target");
      ids.add(target.id.toLowerCase()); units.add(target.unitId);
      const scoped = unitReportSnapshot(snapshot, target.unitId);
      const scopedFiles: PublishedMetric[] = [];
      const selected = await aggregateMetrics(scoped, metrics, scopedFiles);
      documents.push({ ...target, snapshotDigest: scoped.digest, files: scopedFiles,
        markdown: await reporter.render(structuredClone(scoped), structuredClone(selected),
          { unitId: target.unitId, evidenceRoot: "../../" }) });
    }
    markdown = await reporter.render(structuredClone(snapshot), structuredClone(values));
  } catch (error) {
    await store.saveReportBundle({ snapshotDigest: snapshot.digest, mode, files: [], documents: [], markdown: null });
    throw error;
  }
  await store.saveReportBundle({ snapshotDigest: snapshot.digest, mode, files, markdown, documents });
}

async function loadReporting(manifest: RunManifest, runDir: string) {
  const saved = expectRecord(
    parse(await readFile(join(runDir, "config.yaml"), "utf8"), { maxAliasCount: 100 }),
    "saved configuration",
  );
  const metrics = saved.metrics;
  if (!Array.isArray(metrics)) throw new TypeError("saved metrics must be a list");
  const selections = metrics.map((value, index) => parseSelection(value, `metrics[${index}]`));
  const reporter = parseSelection(saved.reporter, "reporter");
  const ctx = new Context();
  try {
    await ctx.plugin(registry);
    await ctx.plugin(benchmarks);
    await ctx.plugin(metricsPlugin);
    await ctx.plugin(reportersPlugin);
    const directory = resolve(manifest.pluginRuntime?.configDirectory ?? runDir);
    const patchPath = manifest.pluginRuntime?.patchPath ?? join(directory, "cordis.patch.yaml");
    const providers = new Set<string>();
    const protocolName = manifest.protocol.name;
    const protocolProvider = manifest.pluginRuntime?.reportingProviders?.["protocol:" + protocolName];
    if (protocolProvider) providers.add(protocolProvider);
    const benchmark = saved.benchmark === undefined ? undefined : parseSelection(saved.benchmark, "benchmark");
    const benchmarkProvider = benchmark && manifest.pluginRuntime?.reportingProviders?.["benchmark:" + benchmark.name];
    if (benchmarkProvider) providers.add(benchmarkProvider);
    for (const selection of [
      ...selections.map(selection => ({ role: "metrics" as const, name: selection.name })),
      { role: "reporter" as const, name: reporter.name },
    ]) {
      if (ctx.evaluator.has(selection.role, selection.name)) continue;
      const provider = manifest.pluginRuntime?.reportingProviders?.[`${selection.role}:${selection.name}`];
      if (!provider)
        throw new Error(`Saved run lacks reporting provider metadata: ${selection.role}:${selection.name}`);
      providers.add(provider);
    }
    for (const id of providers) {
      const entry = manifest.pluginRuntime?.entries.find(entry => entry.id === id);
      if (entry) {
        const plugin = await loadPluginModule(entry, entry.bundledVersion === undefined ? patchPath : bundledPluginPatchPath());
        if ((entry.bundledVersion ?? manifest.pluginVersions[entry.id]) !== plugin.version)
          throw new Error(`Plugin version differs from saved run: ${entry.id}`);
        await ctx.plugin(plugin.plugin as Plugin);
      } else {
        // Installed plugins that the saved run recorded only by version.
        const installed = readPluginCatalog().find(plugin => plugin.id === id);
        if (!installed) throw new Error(`Missing installed reporting plugin: ${id}`);
        if (manifest.pluginVersions[id] !== installed.version) throw new Error(`Plugin version differs from saved run: ${id}`);
        await ctx.plugin(await loadInstalledPlugin(installed) as Plugin);
      }
    }
    const { codec } = ctx.evaluator.protocol(protocolName).results;
    assertCodec(codec, manifest.protocol);
    const createMetrics = selections.map(selection => ctx.evaluator.prepare("metrics", selection));
    const createReporter = ctx.evaluator.prepare("reporter", reporter);
    const runtime = {
      configDirectory: directory,
      resolvePath: (path: string) => resolve(directory, path),
    };
    const instances: Metrics[] = [];
    for (const create of createMetrics) instances.push(await create(runtime));
    const provider = ctx.evaluator.protocol(protocolName).reporting;
    const renderer = await createReporter(runtime);
    const content = benchmark && ctx.evaluator.benchmarkReport(benchmark.name);
    if (benchmarkProvider && !content) throw new Error("Saved benchmark reporting extension is unavailable");
    renderer.configure?.([...(provider ? [provider] : []), ...(content ? [content] : []), ...instances.flatMap(m => m.reporting ?? [])]);
    return { codec, metrics: instances, reporter: renderer, dispose: () => ctx.fiber.dispose() };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

export async function rebuildReport(runDir: string): Promise<void> {
  const store = new LocalRunStore();
  try {
    const manifest = await store.open(resolve(runDir));
    const reporting = await loadReporting(manifest, resolve(runDir));
    try {
      if (manifest.status !== "running" && manifest.status !== "cancelled") {
        const snapshot = await store.snapshot();
        validateSnapshot(snapshot, reporting.codec);
        const status = resolveRunStatus(snapshot);
        if (status !== manifest.status) await store.updateRun({ status });
      }
      await saveReport(store, reporting.metrics, reporting.reporter, reporting.codec);
    } finally {
      await reporting.dispose();
    }
  } finally {
    await store.close();
  }
}

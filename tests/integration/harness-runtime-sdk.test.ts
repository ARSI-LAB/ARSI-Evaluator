import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  bindHarnessSource, exportHarnessRuntime, fixedHarnessRuntimeIdentity, inspectHarnessRuntime, lockHarnessRuntime, solverNames,
  type HarnessRuntimeRequest, type JsonValue,
} from "../../src/index.js";
import { fingerprintConfig } from "../../src/core/results/run-manifest.js";
import { localJiuwenswarmProcess } from "../../src/runtimes/jiuwenswarm/build.js";
import { nativeRuntimeInput } from "../../src/runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";
import { NetworkRuntime } from "../../src/infrastructure/network/runtime.js";

let root: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-sdk-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function request(name: string, runtime?: JsonValue): HarnessRuntimeRequest {
  return { solver: { name, ...(runtime === undefined ? {} : { config: { runtime } }) },
    directory: root, environment: "local", signal };
}

const releases: Record<string, string> = {
  codex: "0.167.0", claudecode: "2.1.322", codebuddy: "2.183.0", qwencode: "0.28.0",
  kimicode: "2.7.0", minimaxcode: "0.7.8", opencode: "1.19.6", trae: "0.214.1", zcode: "0.17.1",
  dsh: "0.2.2-rc.1", pi: "1.1.0", simpleagent: "1.1.0", hermes: "0.21.6", deepagents: "0.7.15",
  jiuwenswarm: "0.2.11",
};

test.each(solverNames.filter(name => name !== "custom"))("%s inspects, restores and exports through its registered Solver", async name => {
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("unexpected network"));
  const builtIn = name === "choice-logprobs" || name === "dify";
  const version = releases[name];
  const initial = await inspectHarnessRuntime(request(name));
  expect(initial.config).toEqual(builtIn ? {} : { version: "latest" });
  expect(initial.inspection.status).toBe("recognized");
  if (!builtIn) expect(version).toBeTruthy();
  const target = request(name, version ? { version } : undefined);
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  expect(previous).toMatchObject({ schemaVersion: 1, solver: name, identity: version ? { version } : {} });
  expect(await lockHarnessRuntime({ ...target, destination, previous })).toEqual(previous);
  const exported = await exportHarnessRuntime({ ...target, destination: join(root, "replay"), previous });
  expect(exported).toEqual(version ? { runtime: { version } } : {});
  expect(fetch).not.toHaveBeenCalled();
}, 30_000);

test("only the first lock resolves latest, without capturing unrelated solver options", async () => {
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch")
    .mockResolvedValueOnce(Response.json({ name: "@openai/codex", version: "0.171.0" }));
  const target = request("codex");
  target.solver.config = { resources: { path: "do-not-serialize" } };
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  expect(previous.identity.version).toBe("0.171.0");
  expect(JSON.stringify(previous)).not.toContain("do-not-serialize");
  const retry = request("codex", { version: "latest" });
  expect(await lockHarnessRuntime({ ...retry, previous, destination })).toEqual(previous);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(lockHarnessRuntime({ ...request("codex", { version: "0.167.0" }), destination, previous }))
    .rejects.toThrow(/selection changed/);
  await expect(lockHarnessRuntime({ ...retry, destination, previous: { ...previous, schemaVersion: 2 } }))
    .rejects.toThrow(/selection changed/);
  await expect(exportHarnessRuntime({ ...target, destination })).rejects.toThrow(/pinned/);
}, 30_000);

test("a fixed executable survives removal of its input and never captures a sibling", async () => {
  const cli = join(root, "agent");
  await writeFile(cli, "#!/bin/sh\ncat\n", { mode: 0o755 });
  await writeFile(join(root, "auth.json"), "private");
  const target = request("custom", { path: "./agent" });
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  expect(target.solver.config?.runtime).toEqual({ path: "./agent" });
  expect(await readdir(join(destination, "runtime"))).toEqual(["agent"]);
  await rm(cli);
  expect(await lockHarnessRuntime({ ...target, previous, destination })).toEqual(previous);
  const input = request("custom", previous.config);
  const replay = join(root, "replay");
  const result = await exportHarnessRuntime({ ...input, previous, destination: replay });
  expect(result).toEqual({ runtime: { path: "./runtime/agent" },
    files: [{ path: "./runtime/agent", digest: previous.identity.digest }] });
  const path = join(destination, "runtime/agent");
  await writeFile(path, "changed");
  await expect(lockHarnessRuntime({ ...target, previous, destination })).rejects.toThrow(/digest mismatch/);
  await expect(exportHarnessRuntime({ ...input, previous, destination: join(root, "other") })).rejects.toThrow(/digest mismatch/);
  await rm(path);
  await expect(inspectHarnessRuntime({ ...target, previous })).rejects.toThrow(/ENOENT/);
}, 30_000);

test("legacy selector and digest are both checked before migrating a fixed executable", async () => {
  const path = join(root, "legacy");
  await writeFile(path, "test");
  const target = request("custom", { path: "original" });
  const previous = { path, selector: fingerprintConfig({ name: "custom", path: join(root, "original"), source: null }),
    sha256: createHash("sha256").update("test").digest("hex") };
  const lock = await lockHarnessRuntime({ ...target, destination: root, previous });
  expect(lock).toMatchObject({ schemaVersion: 1, solver: "custom", config: { path: await realpath(path) } });
  await expect(inspectHarnessRuntime({ ...target, previous: { ...previous, selector: "bad" } })).rejects.toThrow(/selection/);
  await expect(inspectHarnessRuntime({ ...target, previous: { ...previous, sha256: "bad" } })).rejects.toThrow(/digest/);
}, 30_000);

test("a source candidate can change code without changing the declared build or entry", async () => {
  const src = join(root, "project");
  await mkdir(src);
  await writeFile(join(src, "main.py"), "print(1)");
  const entry = { executable: "python3", args: ["main.py"] };
  const build = [{ executable: "node", args: ["prepare.mjs"] }];
  const target = request("custom", { path: "project", build, entry });
  target.environment = "docker";
  const inspected = await inspectHarnessRuntime(target);
  expect(inspected.source?.directory).toBe(await realpath(src));
  const previous = await lockHarnessRuntime({ ...target, candidateSource: true, destination: join(root, "lock") });
  const candidate = join(root, "edited");
  await mkdir(candidate);
  await writeFile(join(candidate, "main.py"), "print(2)");
  const destination = join(root, "export");
  const edited = { ...target, solver: { name: "custom", config: { runtime: { path: candidate, entry, build } } },
    previous, sourceDirectory: candidate, destination };
  const result = await exportHarnessRuntime(edited);
  expect(result.runtime).toEqual({ path: "./source", build, entry });
  expect(await readFile(join(destination, "source/main.py"), "utf8")).toBe("print(2)");
  await expect(exportHarnessRuntime({ ...edited, solver: { name: "custom", config: { runtime: { path: candidate, entry } } } }))
    .rejects.toThrow(/selection/);
  expect(await readFile(join(src, "main.py"), "utf8")).toBe("print(1)");
}, 30_000);

test("the installed JiuwenSwarm process remains coupled to its local Python environment", async () => {
  const win = process.platform === "win32";
  const bin = join(root, win ? "Scripts" : "bin");
  const site = join(root, win ? "Lib" : "lib/python3.11", "site-packages");
  await mkdir(join(site, "workswarm-0.2.11.dist-info"), { recursive: true });
  await mkdir(bin);
  const path = join(bin, win ? "jiuwenswarm-process.exe" : "jiuwenswarm-process");
  await writeFile(path, "launcher", { mode: 0o755 });
  const target = request("jiuwenswarm", { path });
  await expect(inspectHarnessRuntime(target)).rejects.toThrow(/interpreter beside/);
  await writeFile(join(bin, win ? "python.exe" : "python"), "python", { mode: 0o755 });
  await expect(inspectHarnessRuntime({ ...target, environment: "docker" })).rejects.toThrow(/local only/);
  const { environment: _local, ...implicit } = target;
  await expect(inspectHarnessRuntime({ ...implicit, benchmark: { name: "gpqa" } })).rejects.toThrow(/local only/);
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  expect(previous.config).toEqual({ path: await realpath(path) });
  expect(previous.identity.version).toBe("0.2.11");
  const result = await exportHarnessRuntime({ ...target, destination, previous });
  expect(result.runtime).toEqual({ source: "local" });
  expect(result.requirements?.join()).toContain("workswarm==0.2.11");
  expect(JSON.stringify(result)).not.toContain(root);
  expect(await readdir(root)).not.toContain("lock");
  // Omission in the former ARSI selector meant local discovery, even after SDK migration.
  const legacy = {
    selector: fingerprintConfig({ name: "jiuwenswarm", path: null, source: "local" }),
    path, localInstallation: true, sha256: createHash("sha256").update(await readFile(path)).digest("hex"),
  };
  const original = request("jiuwenswarm");
  const restored = await lockHarnessRuntime({ ...original, destination, previous: legacy });
  expect(restored.config).toEqual({ path: await realpath(path) });
  expect(await lockHarnessRuntime({ ...original, destination, previous: restored })).toEqual(restored);
  const explicit = request("jiuwenswarm", { version: "latest" });
  await expect(lockHarnessRuntime({ ...explicit, destination, previous: restored })).rejects.toThrow(/selection/);
  const python = join(bin, win ? "python.exe" : "python");
  await writeFile(python, "replaced");
  await expect(exportHarnessRuntime({ ...target, destination, previous })).rejects.toThrow(/installation changed/);
  await writeFile(python, "python");
  await rename(join(site, "workswarm-0.2.11.dist-info"), join(site, "workswarm-0.2.12.dist-info"));
  await expect(lockHarnessRuntime({ ...target, destination, previous })).rejects.toThrow(/selection/);
}, 30_000);

test("resource changes do not mask independent dependencies, build or platform changes", () => {
  const facts = { harness: "pi", runtimeRecipeContent: "build", runtimeContent: "all", runtimeSourceContent: "src",
    runtimeArtifactContent: "binary", runtimeDependencyContent: "deps", runtimePlatform: "platform",
    solverResourceContent: "skills", artifact: "skills" };
  const fixed = fixedHarnessRuntimeIdentity(facts, false);
  expect(fixed).toEqual({ harness: "pi", runtimeRecipeContent: "build", runtimeSourceContent: "src",
    runtimeArtifactContent: "binary", runtimeDependencyContent: "deps", runtimePlatform: "platform" });
  expect(fixedHarnessRuntimeIdentity(facts, true)).toEqual({ harness: "pi", runtimeRecipeContent: "build",
    runtimeDependencyContent: "deps", runtimePlatform: "platform" });
  expect(fixedHarnessRuntimeIdentity({ ...facts, harness: "custom" }, false).runtimeContent).toBe("all");
  expect(facts.runtimeContent).toBe("all");
});

test("the pinned recipe survives latest migration and rejects changes in the original release", async () => {
  const prior = { version: "0.2.11" };
  const target = { ...request("jiuwenswarm"), destination: root, previousConfig: prior };
  expect((await lockHarnessRuntime(target)).config).toEqual(prior);
  await expect(lockHarnessRuntime({ ...target, ...request("jiuwenswarm", { version: "0.2.12" }) }))
    .rejects.toThrow(/selection changed/);
  await expect(lockHarnessRuntime({ ...target, previousConfig: {} })).rejects.toThrow(/no pinned/);
  await expect(inspectHarnessRuntime({ ...request("choice-logprobs"), environment: "docker" }))
    .rejects.toThrow(/requires environment: local/);
});

test("inspection checks target, tools and entry without running build commands", async () => {
  const target = join(root, "agent");
  await mkdir(target);
  await writeFile(join(target, "source.js"), "throw Error('not for inspection')");
  const entry = { executable: "node", args: ["dist.js"] };
  const build = [{ executable: "nonexistent-custom-tool-123" }];
  await expect(inspectHarnessRuntime(request("custom", { path: target, entry }))).rejects.toThrow(/Missing custom entry/);
  const req = request("custom", { path: target, entry, build });
  await expect(inspectHarnessRuntime(req)).rejects.toThrow(/dependency on PATH: nonexistent-custom-tool/);
  const portable = request("custom", { path: target, entry, build, portable: { files: ["dist.js"] } });
  await expect(inspectHarnessRuntime(portable)).rejects.toThrow(/requires Docker/);
  await expect(inspectHarnessRuntime({ ...portable, environment: "docker", platform: "linux/arm64" }))
    .rejects.toThrow(/linux\/amd64/);
  await expect(inspectHarnessRuntime({ ...portable, environment: "docker", platform: "linux/amd64" }))
    .resolves.toMatchObject({ inspection: { preparation: "build" } });
  expect(await readdir(target)).toEqual(["source.js"]);
  const arm = Buffer.alloc(64);
  arm.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  arm.writeUInt16LE(0xb7, 18);
  await writeFile(join(target, "agent"), arm);
  await expect(inspectHarnessRuntime({
    ...request("custom", { path: join(target, "agent") }), environment: "docker", platform: "linux/amd64",
  })).rejects.toThrow(/incompatible/);
}, 30_000);

test("snapshotting rejects private program files and prevents silent build changes", async () => {
  const path = join(root, "agent");
  await mkdir(path);
  await writeFile(join(path, "main.py"), "print(1)");
  const entry = { executable: "python3", args: ["main.py"] };
  const target = { ...request("custom", { path, entry }), environment: "docker" };
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  await expect(lockHarnessRuntime({ ...target, previous, destination,
    solver: { name: "custom", config: { runtime: { path, entry: { ...entry, args: ["main.py", "--other"] } } } },
  })).rejects.toThrow(/selection/);
  await writeFile(join(path, "jobs-token"), "private");
  await expect(lockHarnessRuntime({ ...target, destination: join(root, "blocked") })).rejects.toThrow(/Private state/);
  await rename(join(path, "jobs-token"), join(path, ".env"));
  await expect(lockHarnessRuntime({ ...target, destination: join(root, "secret") })).rejects.toThrow(/sensitive/);
}, 30_000);

test.each([
  ["trae", "latest"], ["zcode", "latest"], ["trae", "fixed"], ["zcode", "fixed"],
] as const)("%s stages its %s release after the channel changes", async (name, selection) => {
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("Unexpected latest lookup"));
  const version = "0.226.0";
  if (name === "trae") {
    const artifacts = ["traex-linux-x86_64.tar.gz", "traex-windows-x86_64.zip"].map(filename => ({
      url: "https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/releases/" + version + "/" + filename,
      filename, platform: filename.endsWith(".zip") ? "windows-x86_64" : "linux-x86_64",
      compression: filename.endsWith(".zip") ? "zip" : "tar.gz", layout_version: 1, size: 100, sha256: "a".repeat(64),
    }));
    fetch.mockResolvedValueOnce(Response.json({ channel: "public", release_channel: "stable", version, artifacts }));
  } else {
    if (selection === "latest") {
      fetch.mockResolvedValueOnce(Response.json({ tag_name: "v5.0.0" }))
        .mockResolvedValueOnce(Response.json({ sha: "b".repeat(40) }));
    } else {
      fetch.mockResolvedValueOnce(Response.json([
        { tag_name: "v7.0.0", target_commitish: "f".repeat(40), prerelease: true },
        { tag_name: "v6.0.0", target_commitish: "a".repeat(40) },
        { tag_name: "v5.0.0", target_commitish: "b".repeat(40) },
      ])).mockResolvedValueOnce(Response.json({ version: "0.229.0" }));
    }
    fetch.mockResolvedValueOnce(Response.json({ version }))
      .mockResolvedValueOnce(new Response("source bytes"));
  }
  const target = request(name, selection === "fixed" ? { version } : undefined);
  const previous = await lockHarnessRuntime({ ...target, destination: root });
  if (selection === "fixed") {
    for (const [url] of fetch.mock.calls) expect(String(url)).not.toContain("latest");
    if (name === "trae") expect(String(fetch.mock.calls[0]?.[0])).toContain("/releases/" + version + "/manifest.json");
  }
  expect(previous.config.version).toBe(version);
  expect(previous.identity.digest).toBeTruthy();
  const count = fetch.mock.calls.length;
  const restored = await lockHarnessRuntime({ ...target, previous, destination: root });
  expect(restored).toEqual(previous);
  const replay = await exportHarnessRuntime({ ...request(name, restored.config), previous, destination: root });
  expect(replay.runtime).toEqual(restored.config);
  const network = new NetworkRuntime();
  try {
    const source = parseRuntimeSource(replay.runtime, true);
    const input = await nativeRuntimeInput(name, source, root, signal, network);
    try {
      const file = input?.files.find(entry => entry.target.endsWith("-lock.json"));
      if (!file) throw new Error("Missing release metadata");
      const metadata = JSON.parse(await readFile(file.source, "utf8"));
      if (name === "zcode") expect(metadata).toMatchObject({ commit: "b".repeat(40), cliVersion: version });
      else {
        expect(metadata.platforms["linux-x64"]).toEqual([expect.objectContaining({
          layout: 1, source: "releases/0.226.0/traex-linux-x86_64.tar.gz", target: "traecli",
        })]);
        expect(metadata.platforms["win32-x64"][0].target).toBe("traecli.exe");
      }
    } finally { await input?.dispose?.(); }
    expect(fetch).toHaveBeenCalledTimes(count);
    await expect(inspectHarnessRuntime(request(name, { version, releaseLock: { url: "https://invalid" } }))).rejects.toThrow();
    await expect(lockHarnessRuntime({ ...target, previous: { ...previous, config: { version, releaseLock: {} } }, destination: root }))
      .rejects.toThrow(/selection/);
  } finally { await network.dispose(); }
}, 30_000);

test("ZCode reads the same commit from the contents API during a raw CDN outage", async () => {
  const commit = "c".repeat(40);
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("unexpected lookup"))
    .mockResolvedValueOnce(Response.json({ tag_name: "v5.0.0" }))
    .mockResolvedValueOnce(Response.json({ sha: commit }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ name: "zcode-cli", version: "0.18.0" }))
    .mockResolvedValueOnce(new Response("source archive"));
  const target = { ...request("zcode"), destination: root };
  const lock = await lockHarnessRuntime(target);
  expect(fetch.mock.calls[2]?.[0]).toContain("/" + commit + "/apps/zcode-cli/package.json");
  expect(fetch.mock.calls[3]?.[0]).toContain("/contents/apps/zcode-cli/package.json?ref=" + commit);
  expect(fetch.mock.calls[3]?.[1]?.headers).toMatchObject({ accept: "application/vnd.github.raw+json" });
  expect(fetch.mock.calls[3]?.[1]?.signal).toBe(fetch.mock.calls[2]?.[1]?.signal);
  expect(lock.config).toMatchObject({ version: "0.18.0", releaseLock: { commit, cliVersion: "0.18.0" } });
  expect(await lockHarnessRuntime({ ...target, previous: lock })).toEqual(lock);
  expect(fetch).toHaveBeenCalledTimes(5);
});

test.each([403, 404, 429])("ZCode preserves a raw manifest HTTP %i without another request", async status => {
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("unexpected lookup"))
    .mockResolvedValueOnce(Response.json([{ tag_name: "v5.0.0", target_commitish: "d".repeat(40) }]))
    .mockResolvedValueOnce(new Response(null, { status }));
  await expect(lockHarnessRuntime({ ...request("zcode", { version: "0.18.0" }), destination: root }))
    .rejects.toThrow("HTTP " + status);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("ZCode stops an aborted metadata lookup before contacting the fallback endpoint", async () => {
  const controller = new AbortController();
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("unexpected lookup"))
    .mockResolvedValueOnce(Response.json([{ tag_name: "v5.0.0", target_commitish: "d".repeat(40) }]))
    .mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled during lookup"));
      return new Response(null, { status: 503 });
    });
  await expect(lockHarnessRuntime({
    ...request("zcode", { version: "0.18.0" }), signal: controller.signal, destination: root,
  })).rejects.toThrow("cancelled during lookup");
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("TRAE preserves legacy sidecars and the separately pinned sandbox executable", async () => {
  const network = new NetworkRuntime();
  const version = "0.221.0";
  const asset = (file: string) => ({
    url: "https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/releases/" + version + "/" + file,
    size: 100, sha256: "a".repeat(64),
  });
  const artifacts = ["linux-x86_64.gz", "windows-x86_64.exe.gz"].map(target => ({
    ...asset("traex-" + target), sidecars: [asset("traex-code-mode-host-" + target)],
  }));
  vi.spyOn(network, "fetch").mockResolvedValueOnce(Response.json({
    channel: "public", release_channel: "stable", version, artifacts,
  }));
  try {
    const input = await nativeRuntimeInput("trae", undefined, root, signal, network);
    try {
      const file = input?.files.find(entry => entry.target.endsWith("release-lock.json"));
      if (!file) throw new Error("Missing release metadata");
      const linux = JSON.parse(await readFile(file.source, "utf8")).platforms["linux-x64"];
      expect(linux.map((entry: { target: string }) => entry.target))
        .toEqual(["traecli", "traex-code-mode-host", "traecli-resources/bwrap"]);
    } finally { await input?.dispose?.(); }
  } finally { await network.dispose(); }
});

test.each([
  ["terminalbench", "docker"], ["gpqa", "docker"], ["mmlu", "local"],
] as const)("%s uses the benchmark profile when the runtime target is omitted", async (name, environment) => {
  const { environment: _unused, ...input } = request("pi", { version: "1.1.0" });
  const target = { ...input, benchmark: { name }, destination: root };
  const previous = await lockHarnessRuntime(target);
  expect(await lockHarnessRuntime({ ...target, environment, previous })).toEqual(previous);
  const other = environment === "docker" ? "local" : "docker";
  await expect(lockHarnessRuntime({ ...target, environment: other, previous })).rejects.toThrow(/selection/);
}, 30_000);

test("a Git checkout snapshots only runnable inputs, including explicitly selected portable artifacts", async () => {
  const path = join(root, "project");
  await mkdir(path);
  execFileSync("git", ["init", "-q", path]);
  await writeFile(join(path, ".gitignore"), "private.db\nmain.mjs\n");
  await writeFile(join(path, "private.db"), "unrelated");
  await writeFile(join(path, "main.mjs"), "console.log(1)");
  await writeFile(join(path, "other.ts"), "export {}");
  const target = { ...request("custom", { path, entry: { executable: "node", args: ["main.mjs"] },
    portable: { files: ["main.mjs"] } }), environment: "docker" as const };
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  const files = [".gitignore", "main.mjs", "other.ts"];
  expect(await readdir(join(destination, "runtime/project"))).toEqual(files);
  await rm(path, { recursive: true });
  expect(await lockHarnessRuntime({ ...target, destination, previous })).toEqual(previous);
  const replay = join(root, "replay");
  await exportHarnessRuntime({ ...request("custom", previous.config), environment: "docker", previous, destination: replay });
  expect(await readdir(join(replay, "runtime/project"))).toEqual(files);
}, 30_000);

test("TRAE locks and exports its executable and declared companions only", async () => {
  const path = join(root, "cli");
  await mkdir(join(path, "dependencies"), { recursive: true });
  const elf = Buffer.alloc(64);
  elf.set([127, 69, 76, 70, 2, 1]);
  elf.writeUInt16LE(62, 18);
  await writeFile(join(path, "traex"), elf, { mode: 0o755 });
  await writeFile(join(path, "dependencies/rg"), elf, { mode: 0o755 });
  await writeFile(join(path, "dependencies/private.db"), "private");
  await writeFile(join(path, "unrelated.db"), "private");
  const target = { ...request("trae", { path }), environment: "docker" as const, platform: "linux/amd64" as const };
  const destination = join(root, "lock");
  const previous = await lockHarnessRuntime({ ...target, destination });
  expect(await lockHarnessRuntime({ ...target, previous, destination })).toEqual(previous);
  const replay = join(root, "replay");
  await exportHarnessRuntime({ ...target, solver: { name: "trae", config: { runtime: previous.config } }, previous, destination: replay });
  for (const dir of [destination, replay]) {
    expect(await readdir(join(dir, "runtime/cli"))).toEqual(["dependencies", "traex"]);
    expect(await readdir(join(dir, "runtime/cli/dependencies"))).toEqual(["rg"]);
  }
}, 30_000);

test("a failed snapshot can be retried without deleting another writer's snapshot", async () => {
  const path = join(root, "project");
  await mkdir(path);
  await writeFile(join(path, "main.mjs"), "ok");
  await writeFile(join(path, "jobs-token"), "private");
  const target = request("custom", { path, entry: { executable: "node", args: ["main.mjs"] } });
  const destination = join(root, "lock");
  await expect(lockHarnessRuntime({ ...target, destination })).rejects.toThrow(/private|sensitive/i);
  await rm(join(path, "jobs-token"));
  const previous = await lockHarnessRuntime({ ...target, destination });
  await expect(lockHarnessRuntime({ ...target, destination })).rejects.toThrow(/EEXIST/);
  expect(await lockHarnessRuntime({ ...target, previous, destination })).toEqual(previous);
}, 30_000);

test.each(["custom", "codex", "claudecode", "codebuddy", "kimicode", "minimaxcode", "opencode", "qwencode", "trae", "zcode"])(
  "%s defers entry file validation until the Application supplies its source", async name => {
    const entry = { executable: "node", args: ["main.mjs"] };
    const target = { ...request(name, { entry }), candidateSource: true };
    const destination = join(root, "replay");
    const previous = await lockHarnessRuntime({ ...target, destination });
    expect(await lockHarnessRuntime({ ...target, previous, destination })).toEqual(previous);
    const sourceDirectory = join(root, "candidate");
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, "README.md"), "no entry");
    const bound = request(name, bindHarnessSource(previous.config, sourceDirectory));
    const replay = { ...bound, sourceDirectory, destination, previous };
    await expect(exportHarnessRuntime(replay)).rejects.toThrow(/entry|main\.mjs|ENOENT/i);
    await writeFile(join(sourceDirectory, "main.mjs"), "console.log(1)");
    expect((await exportHarnessRuntime(replay)).runtime).toEqual({ path: "./source", entry });
    expect(await readFile(join(destination, "source/main.mjs"), "utf8")).toBe("console.log(1)");
  }, 30_000,
);

test.each([["zcode", "0.18.0"], ["trae", "0.226.0"]])("%s requires verified dynamic metadata for replay", async (name, version) => {
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockRejectedValue(new Error("unexpected network"));
  await expect(exportHarnessRuntime({ ...request(name, { version }), destination: root })).rejects.toThrow(/releaseLock/);
  expect(fetch).not.toHaveBeenCalled();
});

test("JiuwenSwarm can run a captured checkout using its original external environment", async () => {
  const path = join(root, "checkout");
  const main = join(path, "jiuwenswarm/channels/process_cli");
  const win = process.platform === "win32";
  const bin = join(path, ".venv", win ? "Scripts" : "bin");
  const launcher = join(bin, win ? "jiuwenswarm-process.exe" : "jiuwenswarm-process");
  const python = join(bin, win ? "python.exe" : "python");
  await mkdir(main, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(main, "main.py"), "");
  await writeFile(join(path, "pyproject.toml"), '[project]\nname = "workswarm"\nversion = "0.2.11"\n');
  await writeFile(launcher, "launcher", { mode: 0o755 });
  await writeFile(python, "interpreter", { mode: 0o755 });
  vi.stubEnv("JIUWENSWARM_BIN", undefined);
  vi.stubEnv("JIUWENSWARM_CHECKOUT", undefined);
  const destination = join(root, "lock");
  await expect(lockHarnessRuntime({ ...request("jiuwenswarm", { path }), destination })).rejects.toThrow(/JIUWENSWARM_BIN/);
  vi.stubEnv("JIUWENSWARM_CHECKOUT", path);
  const target = request("jiuwenswarm", { source: "local" });
  const previous = await lockHarnessRuntime({ ...target, destination });
  const locked = String(previous.config.path);
  expect(await readdir(locked)).not.toContain(".venv");
  expect((await localJiuwenswarmProcess(locked))?.command).toBe(launcher);
  expect(await lockHarnessRuntime({ ...target, previous, destination })).toEqual(previous);
  const replay = { ...request("jiuwenswarm", previous.config), previous, destination: join(root, "replay") };
  const result = await exportHarnessRuntime(replay);
  expect(result.requirements?.join()).toContain("JIUWENSWARM_BIN");
  expect(JSON.stringify(result)).not.toContain(root);
  await writeFile(python, "replaced");
  await expect(lockHarnessRuntime({ ...target, previous, destination })).rejects.toThrow(/installation changed/);
  await expect(exportHarnessRuntime(replay)).rejects.toThrow(/installation changed/);
}, 30_000);

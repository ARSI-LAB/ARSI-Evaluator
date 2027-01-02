import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { createHash } from "node:crypto";
import { HarborShellVerifier, parseShellVerifierConfig } from "../../src/domains/harness/verifiers/shell.js";
import { digestAsset } from "../../src/domains/harness/verifiers/shell-assets.js";
import { assessVerification } from "../../src/domains/harness/verifiers/shell-assessment.js";
import { classifyError } from "../../src/core/errors/classify.js";
import { VerificationError } from "../../src/core/errors/verification-error.js";
import { NetworkRuntime } from "../../src/infrastructure/network/runtime.js";

const asset = { kind: "dataset", name: "corpus", source: "https://example.org/corpus", revision: "r1",
  sha256: createHash("sha256").update("contents").digest("hex"), cache: "bundle" };
const task = { descriptor: { id: "example" } };
const report = (failed: number) => JSON.stringify({ results: {
  summary: { passed: 1, tests: failed + 1, failed, skipped: 0 },
  tests: [{ status: "passed" }, ...Array.from({ length: failed }, () => ({ status: "failed" }))],
} });

test("untrusted console messages cannot turn a complete failed assertion into an invalid evaluation", () => {
  for (const diagnostic of ["HTTP 403", "ModuleNotFoundError", "FileNotFoundError", "Connection refused", "Timeout",
    "ERROR at setup", "RuntimeError: Error downloading"]) {
    expect(assessVerification({ reward: 0 }, "txt", 0, report(1), diagnostic, true))
      .toMatchObject({ rewards: { reward: 0 }, details: { validity: "review", report: { passed: 1, failed: 1 } } });
  }
  expect(assessVerification({ reward: 0 }, "txt", 0, report(1), "assert 1 == 2", true))
    .toMatchObject({ rewards: { reward: 0 }, details: { validity: "verified" } });
  expect(assessVerification({ reward: 0 }, "txt", 1, "", "", false)).toMatchObject({ details: { validity: "review" } });
});

test.each(["setup", "call", "teardown"])("retain native failure and distinguish pytest %s", phase => {
  const text = report(1).replace('"status":"failed"', `"status":"failed","message":"The test failed in the ${phase} phase"`);
  expect(assessVerification({ reward: 0 }, "txt", 0, text, "", true)).toMatchObject({
    rewards: { reward: 0 }, details: { validity: phase === "call" ? "verified" : "review",
      reviewReasons: phase === "call" ? [] : [phase], report: { phases: { [phase]: 1 } } },
  });
});

test("collection diagnostics keep a partial report and reward for review", () => {
  expect(assessVerification({ reward: 0 }, "txt", 0, report(0), "ERROR collecting tests/test.py", true))
    .toMatchObject({ rewards: { reward: 0 }, details: { validity: "review", reviewReasons: ["collection", "zero-without-failure"] } });
});

test.each(["", "not json", '{"results":{"tests":[]}}', report(1).replace('"tests":2', '"tests":3')])(
  "missing mandatory execution evidence retains the raw verdict without a score", text => {
    let failure: unknown;
    try { assessVerification({ reward: 0 }, "txt", 0, text, "error", true); } catch (e) { failure = e; }
    expect(failure).toBeInstanceOf(VerificationError);
    expect(failure).toMatchObject({ evidence: { rewards: { reward: 0 }, evidence: { validity: "incomplete" } } });
    expect(classifyError(failure, { phase: "execute", stage: "verify" }).code).toBe("VERIFIER_RESULT_INCOMPLETE");
  });

test("plans do not allow unpinned caches, path escapes, duplicate selection or arbitrary environment injection", () => {
  const plan = { assets: [asset], unitIds: ["a"] };
  for (const plans of [[plan, plan], [{ ...plan, env: { HF_HOME: "corpus/../a" } }],
    [{ ...plan, env: { PATH: "corpus" } }], [{ ...plan, assets: [{ ...asset, sha256: "bad" }] }],
    [{ ...plan, assets: [{ ...asset, source: "http://localhost" }] }]]) {
    expect(() => parseShellVerifierConfig({ plans })).toThrow();
  }
  expect(new HarborShellVerifier().runtime).toBeUndefined();
});

test("warmup detects missing, unavailable and replaced assets and reuses only pinned content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verifier-cache-"));
  const signal = AbortSignal.timeout(10_000);
  try {
    const network = new NetworkRuntime();
    const runtime = (download: boolean, kind = "dataset") => new HarborShellVerifier(parseShellVerifierConfig({
      plans: [{ unitIds: ["example"], assets: [{ ...asset, kind, download }], env: { GIT_CONFIG_GLOBAL: "corpus" } }],
    }), { services: {}, configDirectory: dir, resolvePath: name => resolve(dir, name), network }).runtime!;
    network.fetch = async () => new Response("", { status: 403 });
    await expect(runtime(false).materialize(task, signal)).rejects.toMatchObject({ code: "VERIFIER_DATASET_UNAVAILABLE" });
    await expect(runtime(true, "dependency").materialize(task, signal)).rejects.toMatchObject({ code: "VERIFIER_DEPENDENCY_FAILED" });
    network.fetch = async () => new Response("wrong");
    await expect(runtime(true).materialize(task, signal)).rejects.toThrow(/digest mismatch/u);
    network.fetch = async () => new Response("contents");
    const receipt = await runtime(true).materialize(task, signal);
    expect(JSON.stringify(receipt)).not.toContain(dir);
    expect(await readFile(join(dir, "bundle"), "utf8")).toBe("contents");
    network.fetch = async () => { throw new Error("must not fetch again"); };
    expect(await runtime(true).materialize(task, signal)).toEqual(receipt);
    expect(await runtime(true).materialize({ descriptor: { id: "elsewhere" } }, signal)).toEqual([]);
    await writeFile(join(dir, "bundle"), "changed");
    await expect(runtime(true).materialize(task, signal)).rejects.toThrow(/identity mismatch/u);
    await mkdir(join(dir, "child"));
    const before = await digestAsset(dir, signal);
    await writeFile(join(dir, "child", "data"), "changed");
    expect(await digestAsset(dir, signal)).not.toBe(before);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("private cache links name existing directories and cannot escape or overlap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verifier-links-"));
  const signal = AbortSignal.timeout(10_000);
  try {
    await mkdir(join(dir, "objects"));
    await mkdir(join(dir, "index"));
    await writeFile(join(dir, "objects", "data"), "bytes");
    const sha256 = await digestAsset(dir, signal);
    const checked = (requiredFiles: string[]) => new HarborShellVerifier(parseShellVerifierConfig({ plans: [{
      unitIds: ["example"], assets: [{ ...asset, cache: ".", sha256, requiredFiles }],
    }] }), { services: {}, configDirectory: dir, resolvePath: name => resolve(dir, name) }).runtime!;
    for (const files of [["../data"], ["/data"], ["objects/../data"], ["a", "a"], []])
      expect(() => checked(files)).toThrow(/requiredFiles/u);
    for (const name of ["objects", "objects/missing"])
      await expect(checked([name]).materialize(task, signal)).rejects.toMatchObject({ code: "VERIFIER_DATASET_UNAVAILABLE" });
    await expect(checked(["objects/data"]).materialize(task, signal))
      .resolves.toMatchObject([{ sha256, requiredFiles: ["objects/data"] }]);
    const runtime = (links: Record<string, string>, path = "corpus") =>
      new HarborShellVerifier(parseShellVerifierConfig({ plans: [{
        unitIds: ["example"], assets: [{ ...asset, cache: ".", sha256, links }], env: { UV_CACHE_DIR: path },
      }] }), { services: {}, configDirectory: dir, resolvePath: name => resolve(dir, name) }).runtime!;
    expect(() => runtime({ "index/a": "../objects" })).toThrow(/relative/u);
    expect(() => runtime({ "index/a": "objects", "index/a/b": "objects" })).toThrow(/overlapping/iu);
    await expect(runtime({ "index/a": "absent" }).materialize(task, signal)).rejects.toThrow(/cache link/u);
    await expect(runtime({}, "corpus/missing").materialize(task, signal)).rejects.toThrow(/required cache/u);
    const receipt = await runtime({ "index/a": "objects" }).materialize(task, signal);
    expect(receipt).toMatchObject([{ sha256, layoutDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
    expect(await digestAsset(dir, signal)).toBe(sha256);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

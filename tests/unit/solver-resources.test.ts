import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { inspectResources } from "../../src/domains/harness/solvers/capabilities.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { releaseInput } from "../../src/runtimes/shared/latest.js";
import { createNativeRuntimeProvider, nativeAdapter, nativeRuntimeInput } from "../../src/runtimes/shared/native-solver-source.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  boundSkills,
  readSkillSnapshot,
  resourcePath,
  validateSnapshot,
  withSkillSnapshot,
} from "../../src/domains/harness/solvers/resources.js";
import {
  prepareRaySolverRuntime,
  projectSolverRuntime,
} from "../../src/infrastructure/ray/solver-runtime-input.js";

const text = "---\nname: check\ndescription: Verify the answer\n---\nRead the units.\n";
async function fixture(run: (root: string, file: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "skill-fixture-"));
  const dir = join(root, "skills", "check");
  try {
    await mkdir(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    await writeFile(file, text);
    await run(root, file);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("native solver resources", () => {
  test("data-only workflows retain their existing publication identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "dify-receipt-"));
    try {
      const content = Buffer.from("kind: app\n");
      await writeFile(join(root, "workflow.yaml"), content, { mode: 0o600 });
      const prior = createHash("sha256").update("dify\0").update(JSON.stringify(["workflow.yaml", content.length])).update(content);
      expect((await inspectResources(root, "dify")).digest).toBe("sha256:" + prior.digest("hex"));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test("validates the resource path independently of the selected resource kinds", () => {
    expect(resourcePath("codex", {})).toBeUndefined();
    const resources = { path: "./candidate" };
    for (const name of ["codex", "pi", "dsh", "hermes", "deepagents", "jiuwenswarm"])
      expect(resourcePath(name, { resources, skills: "disabled" })).toBe("./candidate");
    expect(resourcePath("trae", { resources })).toBe("./candidate");
    expect(() => resourcePath("choice-logprobs", { resources })).toThrow(/does not support/);
    expect(() => resourcePath("codex", { resources: { path: "x", plugin: true } })).toThrow();
  });
  test("retains native skill metadata and UI settings while rejecting undeclared dependencies", async () =>
    fixture(async (root, file) => {
      const settings = join(root, "skills/check/agents");
      await mkdir(settings);
      const yaml = "interface:\n  display_name: Check\npolicy:\n  allow_implicit_invocation: false\n";
      await writeFile(join(settings, "openai.yaml"), yaml);
      await writeFile(file, text.replace("description:", "metadata:\n  short-description: Check units\ndescription:"));
      const snapshot = await readSkillSnapshot(root);
      expect(snapshot.skills[0]!.files).toEqual([{ path: "agents/openai.yaml", executable: false, data: Buffer.from(yaml).toString("base64") }]);
      expect(() => validateSnapshot(snapshot, "codex", { skills: "disabled" })).toThrow(/disabled/);
      await writeFile(join(settings, "openai.yaml"), "dependencies:\n  tools: []\n");
      await expect(readSkillSnapshot(root)).rejects.toThrow(/dependencies/);
      await writeFile(join(settings, "other.yaml"), yaml);
      await expect(readSkillSnapshot(root)).rejects.toThrow(/openai.yaml/);
    }));
  test.each(["trae", "zcode", "codex", "opencode", "qwencode", "claudecode", "kimicode", "minimaxcode", "codebuddy"] as const)(
    "%s source, dependencies and recipe are independent of the Ray resource archive", async name =>
    fixture(async (root, file) => {
      const signal = new AbortController().signal;
      const adapter = nativeAdapter(name)!;
      const version = adapter.version ?? await adapter.pinnedVersion!(signal);
      const manifest = name === "trae" ? "release-lock.json" : name === "zcode" ? "source-lock.json" : undefined;
      const lock = manifest && JSON.parse(await readFile(new URL("../../src/runtimes/" + name + "/assets/" + manifest, import.meta.url), "utf8"));
      async function identify(content: unknown) {
        const prepared = await prepareRaySolverRuntime(
          { name, config: { resources: { path: root } } }, "docker", root,
          () => ({ solverRuntimeInput: async () => withSkillSnapshot(
            manifest ? await releaseInput(name, version, signal, undefined, { [manifest]: content })
              : await nativeRuntimeInput(name, { version }, root, signal), ".", root, signal,
          ) }), signal,
        );
        if (!prepared) throw new Error("Missing release payload");
        const provider = createNativeRuntimeProvider(name, { version }, {
          environmentName: "docker", services: {}, configDirectory: root, resolvePath: path => join(root, path),
          solverRuntimeBinding: prepared.binding,
        }, {});
        try {
          return { digest: prepared.binding.digest, provenance: await provider.provenance(signal) };
        } finally {
          await provider.dispose();
          await prepared.dispose();
        }
      }
      const first = await identify(lock);
      await writeFile(file, text + "Different skill\n");
      const next = await identify(lock);
      expect(next.digest).not.toBe(first.digest);
      expect(next.provenance).toEqual(first.provenance);
      if (manifest) expect((await identify({ ...lock, revision: 2 })).provenance.runtimeSourceContent)
        .not.toBe(first.provenance.runtimeSourceContent);
    }));
  test("rejects scripts, mismatched names and invalid UTF-8", async () =>
    fixture(async (root, file) => {
      await writeFile(file, Buffer.from([0xff]));
      await expect(readSkillSnapshot(root)).rejects.toThrow();
      await writeFile(file, text.replace("name: check", "name: wrong"));
      await expect(readSkillSnapshot(root)).rejects.toThrow(/name/);
      await writeFile(file + ".js", "x");
      await expect(readSkillSnapshot(root)).rejects.toThrow(/only SKILL/);
    }));
  test("a pinned binary with skills retains the built-in release lock", async () =>
    fixture(async (root, file) => {
      const signal = new AbortController().signal;
      const expected = await readSkillSnapshot(root);
      const prepared = await prepareRaySolverRuntime(
        { name: "trae", config: { resources: { path: root }, runtime: { version: "0.214.1" } } },
        "docker",
        root,
        () => ({
          solverRuntimeInput: () => withSkillSnapshot(undefined, ".", root, signal),
        }),
        signal,
      );
      if (!prepared) throw new Error("Missing resource payload");
      try {
        await writeFile(file, text + "Changed\n");
        expect(prepared.binding.entry).toBe("runtime/resources");
        expect(await boundSkills(prepared.binding, root, root)).toEqual(expected);
      } finally {
        await prepared.dispose();
      }
    }));
  test("carries frozen bytes separately from the runtime entry", async () =>
    fixture(async (root, file) => {
      const selection = {
        name: "codex",
        config: { resources: { path: root }, runtime: { version: "0.167.0" } },
      };
      const signal = new AbortController().signal;
      const before = await readSkillSnapshot(root);
      const prepared = await prepareRaySolverRuntime(
        selection,
        "docker",
        root,
        () => ({
          solverRuntimeInput: () =>
            withSkillSnapshot(
              { entry: "runtime", files: [{ source: file, target: "runtime/entry" }] },
              ".",
              root,
              signal,
            ),
        }),
        signal,
      );
      if (!prepared) throw Error("Missing runtime binding");
      try {
        await writeFile(file, text + "Changed\n");
        expect((await readSkillSnapshot(root)).digest).not.toBe(before.digest);
        expect(await boundSkills(prepared.binding, root, root)).toEqual(before);
        expect(projectSolverRuntime(selection, prepared.binding).config.resources.path).toBe(
          "runtime/resources",
        );
      } finally {
        await prepared.dispose();
      }
    }));
});

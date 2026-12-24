import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, onTestFinished } from "vitest";
import { promisify } from "node:util";

async function installer(name: string) {
  const dir = await mkdtemp(join(tmpdir(), "native-install-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  const home = join(dir, "home");
  await mkdir(root);
  const run = async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join("src/runtimes", name, "assets/install.mjs"), root, home],
      { env: { ...process.env, PYTHON_BIN: "unused-python" } },
    );
    return JSON.parse(stdout);
  };
  return { root, home, run };
}

test("Pi registers declared entry points in its private home and rejects escaping paths", async () => {
  const { root, home, run } = await installer("pi");
  const pkg = join(root, "extensions", "tools");
  const agent = join(home, "agent");
  await mkdir(pkg, { recursive: true });
  await mkdir(join(agent, "extensions", "obsolete"), { recursive: true });
  const declare = (file: string) =>
    writeFile(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: [file] } }));
  await declare("./index.ts");
  await writeFile(join(pkg, "index.ts"), "export default function init() {}");
  await writeFile(join(root, "settings.json"), JSON.stringify({ theme: "light", extensions: ["old"] }));
  await run();
  assert.deepEqual(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")), {
    theme: "light",
    extensions: [join(agent, "extensions", "tools", "index.ts")],
  });
  assert.equal(await readFile(join(agent, "AGENTS.md"), "utf8"), "");
  await declare("../outside.ts");
  await assert.rejects(run(), /Invalid Pi extension path/);
});

test(
  "DeepAgents resumes an interrupted install without writing build state to the candidate",
  { skip: process.platform === "win32" },
  async () => {
    const { root, home, run } = await installer("deepagents");
    await writeFile(
      join(root, "langgraph.json"),
      JSON.stringify({ graphs: { agent: "./agent.py:build_agent_for_run" } }),
    );
    await writeFile(join(root, "agent.py"), "def build_agent_for_run(): pass\n");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(join(home, "bin", "python"), '#!/bin/sh\nset -eu\ntouch "$5/build-state"\n', {
      mode: 0o755,
    });
    assert.equal((await run()).reused, false);
    assert.equal((await run()).reused, true);
    assert.deepEqual((await readdir(root)).sort(), ["agent.py", "langgraph.json"]);
    const installs = (await readdir(home)).filter((name) => name.startsWith("project-"));
    assert.equal(installs.length, 1);
    assert.ok((await readdir(join(home, installs[0]!))).includes("build-state"));
  },
);

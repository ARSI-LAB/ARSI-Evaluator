import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import type { EnvironmentSession } from "../../src/core/contracts/environment.js";
import { inspect as inspectDsh } from "../../src/runtimes/dsh/assets/resources.mjs";
import { inspect as inspectPi } from "../../src/runtimes/pi/assets/resources.mjs";
import { uploadCandidate } from "../../src/runtimes/shared/candidate-upload.js";

const signal = new AbortController().signal;
const execute = promisify(execFile);

// Execute the real directory setup and digest checks against an isolated filesystem.
async function fixture(occupied = false) {
  const root = await mkdtemp(join(tmpdir(), "candidate-upload-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const stateRoot = join(root, "state").replaceAll("\\", "/");
  await mkdir(stateRoot);
  await mkdir(join(source, "skills", "demo"), { recursive: true });
  const skill = join("skills", "demo", "SKILL.md");
  await writeFile(join(source, skill), "first", { mode: 0o700 });
  await mkdir(join(source, ".git"));
  await writeFile(join(source, ".git", "config"), "ignored");
  const session: Pick<EnvironmentSession, "runtime" | "start" | "upload"> = {
    runtime: { root, stateRoot, persistent: false, identity: "fixture" },
    async start(command) {
      if (occupied) await mkdir(command.args.at(-1)!);
      await execute(process.execPath, command.args, { cwd: root, signal });
      return {
        stdout: (async function* () {})(), stderr: (async function* () {})(),
        done: Promise.resolve({ code: 0, signal: null }), stop: async () => {},
      };
    },
    async upload(snapshot, target) {
      expect(await readdir(target)).toEqual([]);
      expect(await readdir(snapshot)).toEqual(["skills"]);
      await cp(snapshot, target, { recursive: true });
    },
  };
  return { root, session, source, skill, stateRoot };
}

test.each([["dsh", inspectDsh], ["pi", inspectPi]] as const)(
  "%s stages only locked files into fresh directories when a session is prepared twice",
  async (name, inspect) => {
    const { root, session, source, skill } = await fixture();
    const first = await inspect(source);
    const initial = await uploadCandidate(session, source, inspect, first, signal);
    await writeFile(join(initial, "old"), "previous step");
    await writeFile(join(source, skill), "second");
    await expect(uploadCandidate(session, source, inspect, first, signal)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    const second = await inspect(source);
    const target = await uploadCandidate(session, source, inspect, second, signal);
    expect(target).not.toBe(initial);
    expect(await readFile(join(initial, skill), "utf8")).toBe("first");
    expect(await readdir(target)).toEqual(["skills"]);
    const home = join(root, "home");
    const stub = join(root, "dsh.mjs");
    await writeFile(stub, "// No-op profile bootstrap for this test.");
    const { stdout } = await execute(process.execPath, [
      join("src", "runtimes", name, "assets", "install.mjs"), target, home, second.digest, "test",
    ], { env: { ...process.env, DSH_BIN: stub }, signal });
    expect(JSON.parse(stdout).digest).toBe(second.digest);
    expect(await readFile(join(home, name === "pi" ? "agent" : "", skill), "utf8")).toBe("second");
  }, 30_000,
);

test("a directory collision stops candidate delivery instead of merging contents", async () => {
  const { session, source, stateRoot } = await fixture(true);
  await expect(uploadCandidate(session, source, inspectPi, await inspectPi(source), signal)).rejects.toThrow(/EEXIST/);
  const [target] = await readdir(stateRoot);
  expect(await readdir(join(stateRoot, target!))).toEqual([]);
});

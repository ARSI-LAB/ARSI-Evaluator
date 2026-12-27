import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { attemptHome } from "../../src/runtimes/shared/preparation-state.js";
import { nativeState } from "../../src/runtimes/shared/native-state.js";

test("concurrent local attempts own writable, disposable state but explicit homes remain locked to their installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-state-"));
  const signal = AbortSignal.timeout(10_000);
  const session = {
    metadata: {},
    runtime: { root, stateRoot: join(root, "state"), persistent: true, identity: "local" },
    async start(): Promise<never> { throw Error("Local preparation must not run commands"); },
  };
  const open = () => attemptHome(session, signal, "same");
  try {
    const [one, two] = await Promise.all([open(), open()]);
    expect(one.state).not.toBe(two.state);
    expect(one.env.HOME).toBe(one.env.USERPROFILE);
    expect(one.env.TMPDIR).toBe(one.env.TEMP);
    expect(one.env.TMPDIR).toBe(one.env.TMP);
    for (const path of new Set(Object.values(one.env))) {
      await writeFile(join(path, "first"), "marker", { flag: "wx" });
      await expect(stat(join(path.replace(one.state, two.state), "first"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    await Promise.all([one.release(), two.release()]);
    for (const state of [one.state, two.state]) await expect(stat(state)).rejects.toMatchObject({ code: "ENOENT" });

    const home = join(root, "persistent");
    const missingRoot = { ...session, runtime: { root, persistent: true, identity: "local" } };
    await expect(attemptHome(missingRoot, signal, "same", home)).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
    await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });
    const first = await attemptHome(session, signal, "same", home);
    try { await writeFile(join(first.state, "keep"), "user state"); }
    finally { await first.release(); }
    await expect(attemptHome(session, signal, "changed", home)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    const next = await attemptHome(session, signal, "same", home);
    try { expect(await readFile(join(next.state, "keep"), "utf8")).toBe("user state"); }
    finally { await next.release(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepared Docker steps reuse the same home within their container", () => {
  const root = "/opt/evaluator-agent/state";
  const agent = { executionOwner: { uid: 1001 } };
  const original = nativeState(root, false, agent, { identity: "prepared" });
  expect(nativeState(root, false, agent, { identity: "prepared" })).toEqual(original);
  expect(nativeState(root, false, agent, { identity: "other" }).state).not.toBe(original.state);
  const other = nativeState(root, false, { executionOwner: { uid: 0 } }, { identity: "prepared" });
  expect(other.state).not.toBe(original.state);
  expect(other.env.TMPDIR).not.toBe(original.env.TMPDIR);
  expect(original.env.TMPDIR).not.toContain("/native/");
  expect(original.env.XDG_CACHE_HOME).not.toContain("/native/");
});

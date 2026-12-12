import { afterEach, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { registration } from "../../scripts/installer/registration.mjs";
import { transact } from "../../scripts/installer/transaction.mjs";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const read = path => readFileSync(join(path, "build"), "utf8");
const check = path => expect(read(path)).toMatch(/^[ABC]$/);
const release = version => ({
  build(_stage, path) {
    mkdirSync(path);
    writeFileSync(join(path, "install-manifest.json"), JSON.stringify({ owner: "arsi-evaluator", schemaVersion: 1 }));
    writeFileSync(join(path, "build"), version);
  }, verify: check,
});
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "arsi 单版本 "));
  roots.push(root);
  for (const name of ["network.yaml", "solver-cache"]) writeFileSync(join(root, name), "keep");
  await transact(root, release("A"));
  return root;
}

test("same-version upgrades, downgrade and uninstall do not accumulate files or remove user data", async () => {
  const root = await setup();
  const run = join(root, "results", "gsm8k", "quick-start", "run");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "manifest.json"), "{}");
  const initial = readdirSync(root);
  for (const version of ["B", "C", "A", "A"]) {
    await transact(root, release(version));
    expect(read(join(root, "installation"))).toBe(version);
    expect(readdirSync(root)).toEqual(initial);
  }
  await transact(root, { uninstall: true });
  expect(readdirSync(root).sort()).toEqual(["network.yaml", "results", "solver-cache"]);
  for (const file of ["network.yaml", "solver-cache"]) expect(readFileSync(join(root, file), "utf8")).toBe("keep");
  expect(readFileSync(join(run, "manifest.json"), "utf8")).toBe("{}");
});

test.each(["upgrade", "uninstall"])("rescues legacy app results during %s", async operation => {
  const root = await setup();
  const legacy = join(root, "installation", "app", "results");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "report.md"), "old report");
  await transact(root, operation === "upgrade" ? release("B") : { uninstall: true });
  expect(readFileSync(join(root, "results", "report.md"), "utf8")).toBe("old report");
});

test("rollback leaves legacy results in place and recovery never overwrites existing results", async () => {
  const root = await setup();
  const legacy = join(root, "installation", "app", "results");
  for (const dir of [legacy, join(root, "results"), join(root, "results-recovered")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.md"), dir);
  }
  await expect(transact(root, { ...release("B"), register() { throw Error("injected"); } })).rejects.toThrow("injected");
  expect(readFileSync(join(legacy, "report.md"), "utf8")).toBe(legacy);
  await transact(root, release("B"));
  for (const dir of ["results", "results-recovered"])
    expect(readFileSync(join(root, dir, "report.md"), "utf8")).toBe(join(root, dir));
  expect(readFileSync(join(root, "results-recovered-2", "report.md"), "utf8")).toBe(legacy);
});

test.each(["build", "candidate", "activation", "register"])("preserves A after failure at %s", async phase => {
  const root = await setup();
  const initial = readdirSync(root);
  const fail = () => { throw Error("injected"); };
  await expect(transact(root, { ...release("B"),
    ...(phase === "build" ? { build: fail } : {}),
    verify(path) { if (phase === (path.endsWith("candidate") ? "candidate" : "activation")) fail(); },
    register() { if (phase === "register") fail(); },
  })).rejects.toThrow("injected");
  expect(read(join(root, "installation"))).toBe("A");
  expect(readdirSync(root)).toEqual(initial);
});

test.skipIf(process.platform === "win32").each(["fail", "interrupt"])(
  "restores a partially published launcher and shell profiles on %s", async kind => {
    const root = mkdtempSync(join(tmpdir(), "arsi register "));
    roots.push(root);
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, ".profile"), "original without newline");
    writeFileSync(join(root, ".bashrc"), "second profile\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import { transact } from ${JSON.stringify(new URL("../../scripts/installer/transaction.mjs", import.meta.url).href)};
      import { registration } from ${JSON.stringify(new URL("../../scripts/installer/registration.mjs", import.meta.url).href)};
      const root = process.env.HOME;
      const { register, file } = registration(root);
      const write = fs.writeFileSync;
      fs.writeFileSync = (path, ...args) => {
        if (path === join(root, ".bashrc")) {
          if (!fs.existsSync(file) || !fs.readFileSync(join(root, ".profile"), "utf8").includes("ARSI managed launcher"))
            throw Error("Registration did not start");
          if (process.argv[1] === "interrupt") process.exit(42);
          throw Error("Second profile denied");
        }
        return write(path, ...args);
      };
      syncBuiltinESMExports();
      await transact(root, { register, verify() {}, build(_, candidate) {
        fs.mkdirSync(candidate);
        write(join(candidate, "install-manifest.json"), JSON.stringify({ owner: "arsi-evaluator", schemaVersion: 1 }));
      } });
    `, kind], { encoding: "utf8", env: { ...process.env, HOME: root, SHELL: "/bin/bash" } });
    if (kind === "interrupt") {
      expect(child.status, child.stderr).toBe(42);
      const recovery = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { transact } from ${JSON.stringify(new URL("../../scripts/installer/transaction.mjs", import.meta.url).href)};
        await transact(process.env.HOME, { build: () => false, verify() {} });
      `], { encoding: "utf8", env: { ...process.env, HOME: root } });
      expect(recovery.status, recovery.stderr).toBe(0);
    } else expect(child.stderr).toContain("Second profile denied");
    expect(readFileSync(join(root, ".profile"), "utf8")).toBe("original without newline");
    expect(readFileSync(join(root, ".bashrc"), "utf8")).toBe("second profile\n");
    expect(readdirSync(join(root, "bin"))).toEqual([]);
    expect(readdirSync(root).sort()).toEqual([".bashrc", ".profile", "bin"]);
  },
);

test("concurrent installer and active CLI block replacement", async () => {
  const root = await setup();
  await transact(root, { build: async () => {
    await expect(transact(root, release("B"))).rejects.toThrow("active");
    return false;
  }});
  writeFileSync(join(root, ".cli-" + randomUUID()), JSON.stringify({ host: hostname(), pid: process.pid }));
  await expect(transact(root, release("B"))).rejects.toThrow("running");
  expect(read(join(root, "installation"))).toBe("A");
});

test.each([true, false])("recovers a killed installer after directory replacement, valid=%s", async valid => {
  const root = await setup();
  const url = new URL("../../scripts/installer/transaction.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {transact} from ${JSON.stringify(url)};
    import {cpSync,writeFileSync} from "node:fs";
    import {join} from "node:path";
    await transact(process.argv[1], {
      build(_, path, old) { cpSync(old, path, {recursive:true});writeFileSync(join(path,"build"),"B"); },
      verify(path) { if(path.endsWith("installation")) process.exit(42); },
    });
  `, root], { encoding: "utf8" });
  expect(child.status, child.stderr).toBe(42);
  await transact(root, { build: () => false, verify() { if (!valid) throw Error("invalid B"); } });
  expect(read(join(root, "installation"))).toBe(valid ? "B" : "A");
  expect(readdirSync(root).filter(name => name.startsWith(".install"))).toEqual([]);
});

test("unmanaged directories are never replaced", async () => {
  const root = await setup();
  rmSync(join(root, "installation/install-manifest.json"));
  await expect(transact(root, release("B"))).rejects.toThrow();
  expect(read(join(root, "installation"))).toBe("A");
});

test("uninstall refuses an installation replaced during the confirmation prompt", async () => {
  const root = await setup();
  const manifest = join(root, "installation/install-manifest.json");
  const expectedManifest = readFileSync(manifest, "utf8");
  writeFileSync(manifest, JSON.stringify({ owner: "arsi-evaluator", schemaVersion: 1, version: "B" }));
  await expect(transact(root, { uninstall: true, expectedManifest })).rejects.toThrow("changed");
  expect(read(join(root, "installation"))).toBe("A");
});

test("uninstall preserves an active session and a modified launcher", async () => {
  const root = await setup();
  mkdirSync(join(root, "bin"));
  const { file, register } = registration(root, false);
  await transact(root, { ...release("A"), register });
  const session = join(root, ".cli-" + randomUUID());
  writeFileSync(session, JSON.stringify({ host: hostname(), pid: process.pid }));
  await expect(transact(root, { uninstall: true, register })).rejects.toThrow("running");
  expect(readFileSync(file, "utf8")).toContain("ARSI managed launcher");
  rmSync(session);
  writeFileSync(file, "user command");
  await expect(transact(root, { uninstall: true, register })).rejects.toThrow("unmanaged");
  expect(readFileSync(file, "utf8")).toBe("user command");
  expect(read(join(root, "installation"))).toBe("A");
});

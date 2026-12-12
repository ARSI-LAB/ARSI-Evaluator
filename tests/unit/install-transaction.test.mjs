import { afterEach, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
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
  for (const name of ["network.yaml", "solver-cache", "results"]) writeFileSync(join(root, name), "keep");
  await transact(root, release("A"));
  return root;
}

test("same-version upgrades, downgrade and uninstall do not accumulate files or remove user data", async () => {
  const root = await setup();
  const initial = readdirSync(root);
  for (const version of ["B", "C", "A", "A"]) {
    await transact(root, release(version));
    expect(read(join(root, "installation"))).toBe(version);
    expect(readdirSync(root)).toEqual(initial);
  }
  await transact(root, { uninstall: true });
  expect(readdirSync(root).sort()).toEqual(["network.yaml", "results", "solver-cache"]);
  for (const file of readdirSync(root)) expect(readFileSync(join(root, file), "utf8")).toBe("keep");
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

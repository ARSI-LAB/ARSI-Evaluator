import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { adapter } from "../../src/runtimes/trae/adapter.js";

const base = "https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/";
const version = "0.226.0";
const digest = "a".repeat(64);
const file = (filename: string) => ({ filename, url: base + "releases/" + version + "/" + filename, size: 25, sha256: digest });
const linux = { ...file("traex-linux-x86_64.tar.gz"), platform: "linux-x86_64", compression: "tar.gz", layout_version: 1 };
const windows = { ...file("traex-windows-x86_64.zip"), platform: "windows-x86_64", compression: "zip", layout_version: 1 };

afterEach(() => { vi.unstubAllGlobals(); });

async function latest(artifacts: unknown[]) {
  vi.stubGlobal("fetch", async () => Response.json({ version, channel: "public", release_channel: "stable", artifacts }));
  if (!adapter.release) throw Error("Expected TRAE release resolution");
  const signal = AbortSignal.timeout(3000);
  const resolved = await adapter.release.resolve(signal);
  return (await adapter.release.files(resolved.version, resolved.releaseLock, signal))["release-lock.json"];
}

test("TRAE freezes one verified layout-1 bundle per platform, including the bundled sandbox", async () => {
  expect(await latest([linux, windows])).toEqual({ baseUrl: base, version, platforms: {
    "linux-x64": [{ source: "releases/0.226.0/traex-linux-x86_64.tar.gz", target: "traecli", sha256: digest, size: 25, layout: 1 }],
    "win32-x64": [{ source: "releases/0.226.0/traex-windows-x86_64.zip", target: "traecli.exe", sha256: digest, size: 25, layout: 1 }],
  } });
});

test.each([{ layout_version: 2 }, { sha256: "invalid" }, { size: -1 }, { platform: "linux-aarch64" },
  { filename: "wrong.tar.gz" }, { compression: "zip" },
  { url: "https://example.org/traex-linux-x86_64.tar.gz" }])("TRAE refuses invalid public archives (%#)", async change => {
  await expect(latest([{ ...linux, ...change }, windows])).rejects.toThrow(/release/u);
});

test("TRAE refuses ambiguous public release metadata", async () => {
  await expect(latest([linux, linux, windows])).rejects.toThrow(/duplicate release artifact/u);
});

test("TRAE still resolves separate legacy gzip sidecars and the pinned bubblewrap archive", async () => {
  const artifacts = ["linux-x86_64.gz", "windows-x86_64.exe.gz"].map(name => ({
    ...file("traex-" + name), sidecars: [file("traex-code-mode-host-" + name)],
  }));
  expect(await latest(artifacts)).toMatchObject({ platforms: { "linux-x64": [
    { target: "traecli", sha256: digest }, { target: "traex-code-mode-host", sha256: digest },
    { target: "traecli-resources/bwrap", source: expect.stringMatching(/^deps\/bubblewrap\//u) },
  ] } });
});

const run = promisify(execFile);

test.skipIf(!["linux", "win32"].includes(process.platform) || process.arch !== "x64")(
  "TRAE installs only verified archive members and refuses missing helpers", async () => {
    const root = await mkdtemp(join(tmpdir(), "trae-release-"));
    const win = process.platform === "win32";
    const suffix = win ? ".exe" : "";
    const archive = join(root, win ? "input.zip" : "input.tar.gz");
    const input = join(root, "bundle");
    const target = "traecli" + suffix;
    const helpers = win ? ["traecli-resources/traecli-command-runner.exe",
      "traecli-resources/traecli-windows-sandbox-setup.exe"] : ["dependencies/bwrap"];
    const files = ["traex" + suffix, "unexpected", ...helpers, "traex-code-mode-host" + suffix];
    try {
      for (const path of files) {
        await mkdir(dirname(join(input, path)), { recursive: true });
        await writeFile(join(input, path), path);
      }
      for (const mode of ["digest", "missing", "valid"]) {
        const cwd = join(root, mode);
        await mkdir(cwd);
        await run("tar", [win ? "-acf" : "-czf", archive, ...files.slice(0, mode === "missing" ? -1 : undefined)],
          { cwd: input, windowsHide: true });
        const data = await readFile(archive);
        const sha256 = mode === "digest" ? digest : createHash("sha256").update(data).digest("hex");
        await copyFile("src/runtimes/trae/assets/install.mjs", join(cwd, "install.mjs"));
        await writeFile(join(cwd, "release-lock.json"), JSON.stringify({ baseUrl: base, version, platforms: {
          [process.platform + "-x64"]: [{ source: "fixture", target, size: data.length, sha256, layout: 1 }],
        } }));
        const install = run(process.execPath, ["--eval",
          "globalThis.fetch = async () => new Response(require('node:fs').readFileSync(process.argv[1])); import('./install.mjs');",
          archive], { cwd, windowsHide: true });
        if (mode !== "valid") {
          await expect(install).rejects.toThrow(mode === "digest" ? /SHA-256/u : /Missing TRAE release member/u);
          await expect(readFile(join(cwd, target))).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          await install;
          expect(await readFile(join(cwd, target), "utf8")).toBe("traex" + suffix);
          for (const name of helpers) expect(await readFile(join(cwd, name), "utf8")).toBe(name);
          await expect(readFile(join(cwd, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30000);

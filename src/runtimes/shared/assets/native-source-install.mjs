import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { selectedCli } from "./selected-cli.mjs";

const root = resolve(import.meta.dirname, "../../..");
const plan = JSON.parse(await readFile(join(root, "selection.json"), "utf8"));
const checkout = join(root, "source");
const win = process.platform === "win32";
const childEnv = { ...process.env, CI: "true", HUSKY: "0", NODE_USE_ENV_PROXY: "1" };

function run(command, args, cwd = root, options = {}) {
  const npmOnWindows = command === "npm" && win;
  const executable = npmOnWindows ? process.execPath : command;
  if (npmOnWindows) args = [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args];
  const output = spawnSync(executable, args, { cwd, env: childEnv, stdio: "inherit", windowsHide: true, ...options });
  if (output.error) throw output.error;
  if (output.status !== 0) throw Error(`${plan.name}: ${command} failed (${output.status ?? output.signal})`);
  return output.stdout ?? "";
}

async function metadata(directory) {
  return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
}

async function buildCheckout() {
  const filename = plan.name + (win && ["codex", "opencode"].includes(plan.name) ? ".exe" : "");
  if (plan.name === "codex") {
    let cargo = "cargo";
    if (process.platform === "linux" && existsSync("/opt/evaluator/install-runtime.mjs")) {
      const bootstrap = join(root, "rustup-init.sh");
      run("curl", ["--proto", "=https", "--tlsv1.2", "-fsSL", "https://sh.rustup.rs", "-o", bootstrap]);
      run("sh", [bootstrap, "-y", "--profile", "minimal", "--default-toolchain", "none"]);
      await rm(bootstrap);
      cargo = join(homedir(), ".cargo/bin/cargo");
    }
    const workspace = join(checkout, "codex-rs");
    run(cargo, ["build", "--locked", "--release", "--bin", "codex"], workspace);
    await mkdir(join(root, "built"), { recursive: true });
    await copyFile(join(workspace, "target", "release", filename), join(root, "built", filename));
    await rm(checkout, { recursive: true, force: true });
    return { entry: `built/${filename}`, native: true };
  }
  if (plan.name === "opencode") {
    const manifest = await metadata(checkout);
    const tool = /^bun@(\d+\.\d+\.\d+)/u.exec(manifest.packageManager ?? "")?.[1];
    if (!tool) throw Error("OpenCode checkout must declare a pinned Bun version in packageManager");
    const bun = args => run("npm", ["exec", "--yes", "--package=bun@" + tool, "--", "bun", ...args], checkout);
    bun(["install", "--frozen-lockfile"]);
    bun(["run", "./packages/opencode/script/build.ts", "--single"]);
    const dir = join(checkout, "packages/opencode/dist");
    const paths = (await readdir(dir)).map(name => join(dir, name, "bin", filename)).filter(existsSync);
    if (paths.length !== 1) throw Error("OpenCode build did not produce one native executable");
    await mkdir(join(root, "built"), { recursive: true });
    await copyFile(paths[0], join(root, "built", filename));
    await rm(checkout, { recursive: true, force: true });
    return { entry: `built/${filename}`, native: true };
  }
  const manifest = await metadata(checkout);
  const pnpmVersion = /^pnpm@(\d+\.\d+\.\d+)/u.exec(manifest.packageManager ?? "")?.[1];
  const pnpm = args => run("npm", ["exec", "--yes", "--package=pnpm@" + (pnpmVersion ?? "11.7.0"), "--", "pnpm", ...args], checkout);
  if (plan.name === "zcode") {
    pnpm(["--filter", ".", "--filter", "@zcode/cli...", "install", "--config.node-linker=isolated", "--frozen-lockfile"]);
    pnpm(["--filter", "@zcode/cli...", "build"]);
    return { entry: "source/apps/zcode-cli/packages/cli/dist/zcode.cjs", native: false };
  }
  childEnv.QWEN_SKIP_PREPARE = "1";
  if (existsSync(join(checkout, "pnpm-lock.yaml"))) pnpm(["install", "--frozen-lockfile"]);
  else run("npm", ["ci", "--no-audit", "--no-fund"], checkout);
  delete childEnv.QWEN_SKIP_PREPARE;
  run("npm", ["run", "build"], checkout);
  run("npm", ["run", "bundle"], checkout);
  return { entry: "source/dist/cli.js", native: false };
}

async function prepareOfficial() {
  const path = "node_modules/" + plan.npm;
  const manifest = await metadata(join(root, path));
  if (plan.name === "claudecode" && existsSync(join(root, path, "install.cjs")))
    run(process.execPath, [join(root, path, "install.cjs")]);
  if (plan.name === "opencode" && existsSync(join(root, path, "postinstall.mjs")))
    run(process.execPath, [join(root, path, "postinstall.mjs")]);
  if (plan.name === "minimaxcode" && existsSync(join(root, "node_modules/better-sqlite3")))
    run("npm", ["rebuild", "better-sqlite3", "--no-audit", "--no-fund"]);
  if (existsSync(join(root, plan.entry)))
    return { entry: plan.entry, native: ["claudecode", "opencode"].includes(plan.name) };
  const entries = typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {});
  if (entries.length === 1 && typeof entries[0] === "string") {
    const entry = entries[0].replace(/^\.\//u, "");
    if (!entry.split("/").some(part => !part || part === ".." || /[\\:]/u.test(part)))
      return { entry: `${path}/${entry}`, native: !/\.[cm]?js$/u.test(entry) };
  }
  throw Error(`${plan.name}: published version has no supported CLI entry; provide a compatible artifact`);
}

if (process.argv[2] === "prepare") {
  let launch;
  if (plan.kind === "checkout") launch = await buildCheckout();
  else if (plan.kind === "official") launch = await prepareOfficial();
  else {
    if (plan.kind === "package" && plan.npm && !plan.bundledPlatform && !plan.native) {
      const candidate = join(root, "candidate");
      const manifest = await metadata(candidate);
      if (Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }).length) {
        const locked = existsSync(join(candidate, "package-lock.json")) || existsSync(join(candidate, "npm-shrinkwrap.json"));
        // Published packages run as dependencies. An unlocked installation at
        // the package root would also resolve private development dependencies.
        if (!locked && manifest.devDependencies !== undefined) {
          delete manifest.devDependencies;
          await writeFile(join(candidate, "package.json"), JSON.stringify(manifest));
        }
        run("npm", [locked ? "ci" : "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], candidate);
        if (plan.name === "minimaxcode" && existsSync(join(candidate, "node_modules/better-sqlite3")))
          run("npm", ["rebuild", "better-sqlite3", "--no-audit", "--no-fund"], candidate);
      }
    }
    launch = { entry: plan.entry, native: plan.native === true };
    if (plan.bundledPlatform && !win) {
      for (const dependency of await readdir(join(root, "candidate/node_modules/@openai"))) {
        const vendor = join(root, "candidate/node_modules/@openai", dependency, "vendor");
        for (const triple of await readdir(vendor)) {
          const bin = join(vendor, triple, "bin");
          for (const executable of await readdir(bin)) await chmod(join(bin, executable), 0o755);
        }
      }
    }
  }
  const entry = join(root, launch.entry);
  if (!existsSync(entry)) throw Error(`${plan.name}: prepared runtime entry is missing`);
  if (launch.native) await chmod(entry, 0o755);
  if (plan.name === "trae" && !win) {
    for (const resource of ["traex-code-mode-host", "traecli-resources/bwrap"]) {
      const path = join(dirname(entry), resource);
      if (existsSync(path)) await chmod(path, 0o755);
    }
  }
  await writeFile(join(root, "selected-cli.json"), JSON.stringify(launch));
} else {
  const { executable, prefix } = selectedCli(root, "");
  const options = { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 60_000 };
  const version = run(executable, [...prefix, "--version"], root, options);
  if (!version.trim() || (plan.version && !version.trim().split(/\s+/u).includes(plan.version)))
    throw Error(`${plan.name}: CLI version does not match the selected runtime`);
  const probes = {
    codex: { args: ["exec"], flags: ["--json", "--ephemeral"] },
    trae: { args: ["exec"], flags: ["--json", "--ephemeral"] },
    claudecode: { args: [], flags: ["--print", "--output-format"] },
    codebuddy: { args: [], flags: ["--print", "--output-format"] },
    zcode: { args: [], flags: ["--prompt", "--json", "--mode"] },
    qwencode: { args: [], flags: ["--acp"] },
    kimicode: { args: ["acp"], flags: [] },
    minimaxcode: { args: ["exec"], flags: ["--file"] },
    opencode: { args: ["acp"], flags: [] },
  };
  const probe = probes[plan.name];
  const help = run(executable, [...prefix, ...probe.args, "--help"], root, options);
  if (probe.flags.some(flag => !help.includes(flag))) throw Error(`${plan.name}: CLI is missing required headless options`);
  if (plan.name === "codex" || plan.name === "trae") {
    const home = await mkdtemp(join(tmpdir(), "evaluator-cli-probe-"));
    try {
      const env = { ...childEnv, HOME: home, USERPROFILE: home, CODEX_HOME: home, TRAE_HOME: home };
      const servers = JSON.parse(run(executable, [...prefix, "mcp", "list", "--json"], home, { ...options, env }));
      if (!Array.isArray(servers) || servers.some(server => typeof server?.name !== "string"))
        throw Error("mcp list did not return an array of named servers");
    } catch (error) {
      throw Error(`${plan.name}: CLI does not support MCP discovery through mcp list --json`, { cause: error });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}

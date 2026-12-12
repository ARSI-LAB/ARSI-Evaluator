#!/usr/bin/env node
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { realpathSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const direct = Boolean(process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
const checkout = new URL("../src/cli.ts", import.meta.url);

// Publish the session before inspecting the journal, paired with the installer
// publishing its intent before inspecting sessions.
// Uninstall acquires the installer lock and must not count itself as a running evaluation.
if (direct && process.argv[2] !== "uninstall" && existsSync(new URL("../../install-manifest.json", import.meta.url))) {
  const root = new URL("../../../", import.meta.url);
  const session = new URL(".cli-" + randomUUID(), root);
  writeFileSync(session, JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx" });
  process.on("exit", () => rmSync(session, { force: true }));
  try {
    const transaction = JSON.parse(readFileSync(new URL(".install-transaction.json", root), "utf8"));
    if (transaction.phase === "switching") throw Error("Evaluator installation is being replaced. Retry after installation.");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function pnpm(...args) {
  const windows = process.platform === "win32";
  const executable = windows ? "cmd.exe" : "pnpm";
  const commandArgs = windows ? ["/d", "/s", "/c", `pnpm ${args.join(" ")}`] : args;
  const code = await new Promise((resolve, reject) => {
    const child = spawn(executable, commandArgs, {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      stdio: "inherit",
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) throw new Error(`pnpm ${args[0]} failed with exit code ${code ?? "unknown"}`);
}

// Installed distributions do not ship src/ or scripts/. In a checkout, this
// stable launcher updates stale dist before importing the compiled CLI.
if (direct && process.argv[2] === "run" && existsSync(checkout)) {
  const { ensureCheckoutBuild } = await import("../scripts/checkout-build.mjs");
  await ensureCheckoutBuild(fileURLToPath(new URL("../", import.meta.url)), async () => {
    process.stderr.write("Source changes detected; installing dependencies and rebuilding dist...\n");
    await pnpm("install", "--frozen-lockfile");
    // Frozen installs run prepare. Older checkouts may not have that lifecycle.
    if (!JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts?.prepare) await pnpm("build");
  });
}

const { runCli } = await import("./cli-runtime.js");
export { runCli };

if (direct) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new DOMException("User cancelled", "AbortError"));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    process.exitCode = await runCli(process.argv.slice(2), undefined, controller.signal);
  } catch (error) {
    const { formatError } = await import("./core/errors/diagnostics.js");
    process.stderr.write(formatError(error) + "\n");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

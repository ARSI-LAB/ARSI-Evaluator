import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { parseArgs } from "node:util";
import { build, verify } from "./build.mjs";
import { transact } from "./transaction.mjs";

const { values } = parseArgs({ options: { prefix: { type: "string" }, force: { type: "boolean" },
  uninstall: { type: "boolean" }, "no-modify-path": { type: "boolean" } } });
const win = process.platform === "win32";
const prefix = resolve(values.prefix ?? join(homedir(), ".arsi-evaluator"));
if (/[\r\n]/.test(prefix)) throw Error("Invalid install prefix");
mkdirSync(prefix, { recursive: true });
const root = realpathSync(prefix);
const bin = join(root, "bin");
mkdirSync(bin, { recursive: true });
if (!lstatSync(bin).isDirectory()) throw Error("Expected regular bin directory");
const file = join(bin, win ? "arsi-evaluator.cmd" : "arsi-evaluator");
const launcher = win ? `@echo off
rem ARSI managed launcher
setlocal
set "PATH=%~dp0..\\installation\\node;%PATH%"
"%~dp0..\\installation\\node\\node.exe" "%~dp0..\\installation\\app\\dist\\cli.js" %*
` : `#!/bin/sh
# ARSI managed launcher
base="$(CDPATH= cd -P -- "$(dirname -- "$0")/../installation" && pwd)" || exit 1
export PATH="$base/node/bin:$PATH"
exec "$base/node/bin/node" "$base/app/dist/cli.js" "$@"
`;
if (existsSync(file) && (!lstatSync(file).isFile() || !readFileSync(file, "utf8").includes("ARSI managed launcher")))
  throw Error("Refusing to overwrite existing command: " + file);

function updatePath(remove) {
  if (win) {
    const command = `$ErrorActionPreference='Stop'
$before=[Environment]::GetEnvironmentVariable('Path','User')
$parts=@($before -split ';' | Where-Object { $_ -and $_ -ne $env:ARSI_BIN })
if ($env:ARSI_REMOVE -eq '0') { $parts = @($env:ARSI_BIN) + $parts }
[Environment]::SetEnvironmentVariable('Path',($parts -join ';'),'User')`;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
      { env: { ...process.env, ARSI_BIN: bin, ARSI_REMOVE: remove ? "1" : "0" } });
  } else {
    const line = "export PATH='" + bin.replaceAll("'", "'\\''") + "':\"$PATH\" # ARSI managed launcher";
    for (const name of [".profile", ".bashrc", ".bash_profile", ".zshrc"]) {
      const profile = join(homedir(), name);
      if (!existsSync(profile) && (remove || name !== (basename(process.env.SHELL ?? "") === "zsh" ? ".zshrc" : ".profile"))) continue;
      const text = existsSync(profile) ? readFileSync(profile, "utf8") : "";
      const lines = text.split("\n");
      if (remove && lines.includes(line)) writeFileSync(profile, lines.filter(value => value !== line).join("\n"));
      if (!remove && !lines.includes(line)) writeFileSync(profile, text + (text && !text.endsWith("\n") ? "\n" : "") + line + "\n");
    }
  }
}
function register(remove) {
  if (remove) {
    if (existsSync(join(bin, ".arsi-path"))) updatePath(true);
    rmSync(join(bin, ".arsi-path"), { force: true });
    rmSync(file, { force: true });
    return;
  }
  const next = join(root, ".install-lock/launcher");
  writeFileSync(next, launcher, { mode: 0o755 });
  renameSync(next, file);
  if (!values["no-modify-path"] && !process.env.PATH.split(win ? ";" : ":").includes(bin)) {
    updatePath(false);
    writeFileSync(join(bin, ".arsi-path"), "managed\n");
  }
}

try {
  await transact(root, { uninstall: values.uninstall, register, verify,
    build: (stage, candidate, live) => build(stage, candidate, live, values.force) });
} catch (error) {
  // The transaction has finished its rollback. Do not dump child-process
  // metadata or leave the bootstrap waiting for background handles on error.
  console.error("Evaluator installation failed:", error.message.split("\n")[0]);
  process.exit(1);
}
console.log(values.uninstall ? "Evaluator uninstalled" : "Installed " + file + ". Restart your shell if PATH changed.");

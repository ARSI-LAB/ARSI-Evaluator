import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const win = process.platform === "win32";
const launcher = win ? String.raw`@echo off
rem ARSI managed launcher
setlocal DisableDelayedExpansion
set "base=%~dp0..\installation"
set "PATH=%base%\node;%PATH%"
if "%~1"=="uninstall" goto uninstall
"%base%\node\node.exe" "%base%\app\dist\cli.js" %*
exit /b %errorlevel%

:uninstall
rem The private executable must be closed before the installation is renamed.
set "work=%TEMP%\arsi-remove-%RANDOM%-%RANDOM%-%RANDOM%"
mkdir "%work%" || exit /b 1
copy /b "%base%\node\node.exe" "%work%\node.exe" >nul || (rmdir "%work%" & exit /b 1)
rem Parse cleanup before the command removes this launcher.
(
  "%work%\node.exe" "%base%\app\dist\cli.js" %*
  if errorlevel 1 (
    del "%work%\node.exe"
    rmdir "%work%"
    exit /b 1
  ) else (
    del "%work%\node.exe"
    rmdir "%work%"
    rem End the batch context without reopening the now deleted launcher.
    (goto) 2>nul & "%ComSpec%" /d /c exit 0
  )
)
` : `#!//bin/sh
# ARSI managed launcher
base="$(CDPATH= cd -P -- "$(dirname -- "$0")/../installation" && pwd)" || exit 1
export PATH="$base/node/bin:$PATH"
exec "$base/node/bin/node" "$base/app/dist/cli.js" "$@"
`;

function checkLauncher(file, remove) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !remove) return;
  if (!stat?.isFile()) throw Error("Expected a managed launcher at " + file);
  const text = readFileSync(file, "utf8");
  if (remove ? text !== launcher : !text.includes("ARSI managed launcher"))
    throw Error("Refusing to replace a modified or unmanaged command at " + file);
}

const profiles = [".profile", ".bashrc", ".bash_profile", ".zshrc"];

function userPath(value) {
  const command = value === undefined
    ? "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write([Environment]::GetEnvironmentVariable('Path','User'))"
    : "[Environment]::SetEnvironmentVariable('Path',$env:ARSI_NEW_USER_PATH,'User')";
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + command],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, ARSI_NEW_USER_PATH: value } });
}

// Only known destinations can be restored. Never follow a path from the journal.
function destination(root, key) {
  if (key === "launcher") return join(root, "bin", win ? "arsi-evaluator.cmd" : "arsi-evaluator");
  if (key === "marker") return join(root, "bin/.arsi-path");
  if (!win && profiles.includes(key)) return join(homedir(), key);
  throw Error("Invalid registration target");
}

function current(root, key) {
  if (win && key === "Path") return userPath();
  const path = destination(root, key);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function publish(root, key, value) {
  if (win && key === "Path") return userPath(value);
  const file = destination(root, key);
  if (value === null) return rmSync(file, { force: true });
  if (key === "launcher" || key === "marker") {
    const next = join(root, ".install-lock", key);
    writeFileSync(next, value, { mode: key === "launcher" ? 0o755 : 0o600 });
    renameSync(next, file);
  } else writeFileSync(file, value);
}

export function rollbackRegistration(root, stage) {
  const path = join(stage, "registration.json");
  if (!existsSync(path)) return false;
  const changes = JSON.parse(readFileSync(path, "utf8"));
  const errors = [];
  for (const { key, before, after } of changes.reverse()) {
    try {
      const value = current(root, key);
      if (value === before) continue;
      if (value !== after) throw Error("Registration target changed during recovery: " + key);
      publish(root, key, before);
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Cannot restore registration. Check permissions and retry installation.");
  return true;
}

export function registration(root, modifyPath = true) {
  const bin = join(root, "bin");
  const file = destination(root, "launcher");
  const marker = destination(root, "marker");
  if (!lstatSync(bin).isDirectory()) throw Error("Expected regular bin directory");
  function register(remove, stage) {
    checkLauncher(file, remove);
    const owned = lstatSync(marker, { throwIfNoEntry: false });
    if (owned && (!owned.isFile() || current(root, "marker") !== "managed\n"))
      throw Error("Invalid managed PATH marker");
    const changes = [];
    function change(key, after) {
      const before = current(root, key);
      if (before !== after) changes.push({ key, before, after });
    }
    change("launcher", remove ? null : launcher);
    if (remove ? owned : modifyPath && !process.env.PATH.split(win ? ";" : ":").includes(bin)) {
      if (win) {
        const parts = userPath().split(";").filter(part => part && part.toLowerCase() !== bin.toLowerCase());
        if (!remove) parts.push(bin);
        change("Path", parts.join(";"));
      } else {
        const line = "export PATH='" + bin.replaceAll("'", "'\\''") + "':\"$PATH\" # ARSI managed launcher";
        const fallback = basename(process.env.SHELL ?? "") === "zsh" ? ".zshrc" : ".profile";
        for (const name of profiles) {
          const text = current(root, name);
          if (text === null && (remove || name !== fallback)) continue;
          const lines = (text ?? "").split("\n");
          if (remove && lines.includes(line)) change(name, lines.filter(value => value !== line).join("\n"));
          if (!remove && !lines.includes(line)) change(name, (text ?? "") + (text && !text.endsWith("\n") ? "\n" : "") + line + "\n");
        }
      }
      change("marker", remove ? null : "managed\n");
    }
    if (!changes.length) return;
    // Save preimages before publishing anything. Profiles can contain credentials.
    const next = join(stage, "registration.tmp");
    writeFileSync(next, JSON.stringify(changes), { mode: 0o600, flush: true });
    renameSync(next, join(stage, "registration.json"));
    for (const { key, after } of changes) publish(root, key, after);
  }
  return { file, register };
}

// Only the installed copy is called by the CLI. Never accept a target prefix from argv.
export async function uninstall(expectedManifest) {
  const root = join(import.meta.dirname, "../..");
  const { register } = registration(root);
  const { transact } = await import("./transaction.mjs");
  await transact(root, { uninstall: true, register, expectedManifest });
}

import { join } from "node:path";
import { lstat, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { inspect } from "./resources.mjs";
import { copyFrom, runChild } from "../../shared/stage-files.mjs";

const [root, home, digest] = process.argv.slice(2);
const selected = await inspect(root || undefined, digest);
if (home) {
  const copy = copyFrom(root);
  const uv = process.env.UV_BIN ?? "uv",
    python = process.env.PYTHON_BIN;
  const venv =
    process.platform === "win32" ? join(home, "Scripts", "python.exe") : join(home, "bin", "python");
  const marker = join(home, ".deepagents-installed");
  const installed = await readFile(marker, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const interpreter = await lstat(venv).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!interpreter) {
    if (python) await runChild(python, ["-m", "venv", home], process.env, {}, "venv");
    else await runChild(uv, ["venv", "--python", "3.12", home], process.env, {}, "uv");
  }
  if (installed === selected.digest && interpreter) {
    selected.reused = true;
  } else {
    selected.reused = false;
    // An interrupted dependency install can leave a working interpreter.
    // Keep build outputs and editable-install state out of the candidate.
    const project = await mkdtemp(join(home, "project-"));
    try {
      await copy(".", project);
      await inspect(project, selected.digest);
      if (python) await runChild(venv, ["-m", "pip", "install", "-e", project], process.env, {}, "pip");
      else await runChild(uv, ["pip", "install", "--python", venv, "-e", project], process.env, {}, "uv");
      await writeFile(marker, selected.digest, { mode: 0o600 });
    } catch (error) {
      await rm(project, { recursive: true, force: true });
      throw error;
    }
  }
}
console.log(JSON.stringify({ digest: selected.digest, reused: selected.reused }));

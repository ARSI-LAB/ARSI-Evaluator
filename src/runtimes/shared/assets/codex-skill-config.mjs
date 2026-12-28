import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";

// Ask the CLI to resolve its own config layers and project trust rules.
export async function configuredMcpNames(executable, prefix, env, settings) {
  const { stdout } = await promisify(execFile)(executable, [...prefix, "mcp", "list", "--json", ...settings],
    { env, timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout).map(server => server.name);
}

// Both CLIs discover bundled and project skills themselves and accept only
// per-path exclusions. Query the same installation and attempt HOME used by exec.
async function discoverSkills(executable, prefix, env, settings, classifyError) {
  const cwd = process.cwd();
  const child = spawn(executable, [...prefix, "app-server", ...settings], {
    cwd, env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  const timeout = setTimeout(() => child.kill(), 20000);
  const failure = new Promise((_, reject) => {
    child.once("error", reject);
    child.stdin.on("error", reject);
  });
  try {
    const query = async () => {
      send(1, "initialize", { clientInfo: { name: "evaluator", version: "1" } });
      for await (const line of output) {
        const message = JSON.parse(line);
        if (message.error) throw Error("Skill discovery failed: " + message.error.message);
        if (message.id === 1) send(2, "skills/list", { cwds: [cwd], forceReload: true });
        if (message.id !== 2) continue;
        const listing = message.result?.data?.find(item => item.cwd === cwd);
        if (!Array.isArray(listing?.skills) || (listing.errors !== undefined && !Array.isArray(listing.errors))) {
          throw Error("Incomplete skill list for " + cwd);
        }
        for (const error of listing.errors ?? []) {
          if (!classifyError) throw Error("Incomplete skill list for " + cwd);
          await classifyError(error?.path);
        }
        for (const skill of listing.skills) {
          if (typeof skill.path !== "string" || !skill.path) throw Error("Skill discovery returned an invalid path");
        }
        return listing.skills;
      }
      throw Error("App server closed before returning its skill list");
    };
    return await Promise.race([query(), failure]);
  } finally {
    clearTimeout(timeout);
    output.close();
    child.stdin.end();
    child.kill();
  }
}

export async function disabledSkillConfig(executable, prefix, env, settings) {
  const skills = await discoverSkills(executable, prefix, env, settings);
  const paths = new Set(skills.map(skill => skill.path));
  const entries = [...paths].map(path => "{path=" + JSON.stringify(path) + ",enabled=false}");
  return "skills.config=[" + entries.join(",") + "]";
}

function inside(root, file) {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// Windows Codex can discover the OS account's .agents even after HOME and
// USERPROFILE are replaced. Resolve actual locations, including short paths.
export async function isolateCodexSkills(executable, prefix, env, settings, input) {
  const home = await realpath(env.CODEX_HOME);
  const workspace = await realpath(process.cwd());
  const selected = new Set(input.solverSkills?.map(skill => skill.name));
  const invalidExternal = new Set();
  const classifyError = async path => {
    if (typeof path !== "string" || !isAbsolute(path)) throw Error("Unattributed Codex Skill discovery failure");
    const file = await realpath(path).catch(() => undefined);
    if (!file || inside(home, path) || inside(workspace, path) || inside(home, file) || inside(workspace, file))
      throw Error("Invalid selected, task or workspace Codex Skill");
    if (!/[\\/]\.(agents|codex)[\\/]skills[\\/].+[\\/]SKILL\.md$/iu.test(file))
      throw Error("Unattributed Codex Skill discovery failure");
    invalidExternal.add(file);
  };
  const scan = async () => {
    const excluded = new Set();
    const summary = { builtin: 0, plugin: 0, selected: 0, task: 0, workspace: 0 };
    for (const skill of await discoverSkills(executable, prefix, env, settings, classifyError)) {
      if (skill.enabled === false) continue;
      if (input.toolPolicy?.skills === "disabled") {
        excluded.add(skill.path);
        continue;
      }
      const file = await realpath(skill.path);
      if (skill.scope === "system") summary.builtin++;
      else if (inside(join(home, "plugins"), file)) summary.plugin++;
      else if (inside(join(home, "skills"), file)) {
        if (selected.has(relative(join(home, "skills"), file).split(sep)[0])) summary.selected++;
        else summary.task++;
      } else if (skill.scope === "repo" && inside(workspace, file)) summary.workspace++;
      else excluded.add(skill.path);
    }
    return { excluded, summary };
  };
  const first = await scan();
  const { excluded } = first;
  let { summary } = first;
  if (excluded.size) {
    // Use only the throwaway config, avoiding private paths in process arguments.
    const entries = [...excluded].map(path => "\n[[skills.config]]\npath=" + JSON.stringify(path) + "\nenabled=false\n");
    await appendFile(join(home, "config.toml"), entries.join(""), { mode: 0o600 });
    const verified = await scan();
    if (verified.excluded.size) throw Error("Codex did not apply skill isolation");
    summary = verified.summary;
  }
  if (invalidExternal.size)
    process.stderr.write("Codex skipped " + invalidExternal.size + " invalid external Skill(s) outside the evaluation.\n");
  if (input.outputDir) {
    await mkdir(input.outputDir, { recursive: true });
    await writeFile(join(input.outputDir, "solver-skills.json"),
      JSON.stringify({ ...summary, excluded: excluded.size, invalidExternal: invalidExternal.size }) + "\n", { flag: "wx", mode: 0o600 });
  }
  return { ...summary, excluded: excluded.size, invalidExternal: invalidExternal.size };
}

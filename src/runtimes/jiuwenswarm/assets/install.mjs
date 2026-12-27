import { parse, stringify } from "yaml";

async function readOptional(file) {
  return readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
}
function overlay(base, next) {
  if (
    !next ||
    typeof next !== "object" ||
    Array.isArray(next) ||
    !base ||
    typeof base !== "object" ||
    Array.isArray(base)
  )
    return next;
  return {
    ...base,
    ...Object.fromEntries(
      Object.entries(next).map(([key, value]) => [
        key,
        overlay(Object.hasOwn(base, key) ? base[key] : undefined, value),
      ]),
    ),
  };
}
import { join } from "node:path";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { inspect } from "./resources.mjs";
import { copyFrom } from "../../shared/stage-files.mjs";

const [root, home, digest] = process.argv.slice(2);
const selected = await inspect(root || undefined, digest);
await mkdir(home, { recursive: true });
const entries = root ? await readdir(root) : [];
const copy = copyFrom(root);
if (entries.includes("templates")) await copy("templates", home);
const configFile = join(home, "config", "config.yaml");
const defaults = await readOptional(configFile);
for (const part of ["config", "agent", "plugins"])
  if (entries.includes(part)) await copy(part, join(home, part));
// A later step may reopen this home with live SQLite sidecars. Seed a new
// directory atomically, never merge a snapshot into a running memory store.
if (entries.includes("initial-memory")) {
  const workspace = join(home, "agent", "workspace");
  const memory = join(workspace, "memory");
  const current = await lstat(memory).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (current && !current.isDirectory()) throw new Error("Invalid JiuwenSwarm memory directory");
  if (!current) {
    await mkdir(workspace, { recursive: true });
    const staged = await mkdtemp(join(workspace, ".initial-memory-"));
    try {
      await copy("initial-memory", staged);
      await rename(staged, memory);
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }
}
if (defaults && entries.includes("config")) {
  const current = await readOptional(configFile);
  await writeFile(configFile, stringify(overlay(parse(defaults), parse(current) ?? {})));
}
const skillSources = new Map();
function addSkill(name, source) {
  if (skillSources.has(name.toLowerCase())) throw new Error("Duplicate JiuwenSwarm skill " + name);
  skillSources.set(name.toLowerCase(), { name, source });
}
if (entries.includes("skills")) {
  for (const name of (await readdir(join(root, "skills"))).sort()) addSkill(name, join("skills", name));
}
if (entries.includes("packages")) {
  const catalogs = {
    plugin: "agent/workspace/plugins/plugin_packages",
    agent_template: "agent/workspace/plugins/agent_templates",
    agent_group: ".agent_teams/agent_groups",
  };
  const indices = new Map();
  for (const dir of (await readdir(join(root, "packages"))).sort()) {
    const { id, package_type: type, skills = [] } = JSON.parse(
      await readFile(join(root, "packages", dir, "manifest.json"), "utf8"),
    );
    if (!Object.hasOwn(catalogs, type) || typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/u.test(id))
      throw new Error("Invalid JiuwenSwarm package");
    // A catalog entry alone does not expose a plugin skill to the headless skill_tool.
    if (type === "plugin") {
      if (!Array.isArray(skills)) throw new Error("Expected JiuwenSwarm plugin skills");
      for (const skill of skills) {
        const path = skill?.dir;
        if (typeof path !== "string" || !/^(?:\.\/)?[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/u.test(path))
          throw new Error("Expected a plugin-local JiuwenSwarm skill directory");
        addSkill(path.split("/").at(-1), join("packages", dir, path));
      }
    }
    const catalog = join(home, catalogs[type]);
    const list = indices.get(catalog) ?? [];
    if (list.some((x) => x.id === id)) throw new Error("Duplicate package " + id);
    await copy(join("packages", dir), join(catalog, "built_in", id));
    list.push({ id, installed: true, source: "builtin" });
    indices.set(catalog, list);
  }
  for (const [catalog, plugins] of indices) {
    const path = join(catalog, "marketplace.json");
    const previous = JSON.parse((await readOptional(path)) || "{}");
    const records = new Map(
      (Array.isArray(previous) ? previous : (previous.plugins ?? [])).map((item) => [item.id, item]),
    );
    for (const item of plugins) records.set(item.id, { ...records.get(item.id), ...item });
    await writeFile(
      path,
      JSON.stringify({ ...(Array.isArray(previous) ? {} : previous), plugins: [...records.values()] }),
    );
  }
}
if (skillSources.size) {
  const library = join(home, "agent", "workspace", "skills");
  const statePath = join(library, "skills_state.json");
  const state = JSON.parse((await readOptional(statePath)) || "{}");
  const installed = state.installed_plugins ?? [];
  for (const { name, source } of skillSources.values()) {
    await readFile(join(root, source, "SKILL.md"));
    await copy(source, join(library, name));
    if (!installed.some((item) => item.name === name))
      installed.push({ name, marketplace: "builtin", version: "", installed_at: new Date().toISOString() });
  }
  await writeFile(
    statePath,
    JSON.stringify({ marketplaces: [], local_skills: [], ...state, installed_plugins: installed }),
  );
}
await mkdir(join(home, "config"), { recursive: true });
await writeFile(join(home, "config", "config.yaml"), "{}\n", { flag: "wx" }).catch((error) => {
  if (error.code !== "EEXIST") throw error;
});
const model = process.env.AGENT_MODEL_NAME;
if (!model || /[\r\n]/.test(model)) throw new Error("Missing or invalid model");
await writeFile(
  join(home, "config", ".env"),
  "MODEL_PROVIDER=OpenAI\nMODEL_NAME=" + JSON.stringify(model) + "\n",
  { mode: 0o600 },
);

selected.skills = skillSources.size;
console.log(JSON.stringify({ digest: selected.digest, skills: selected.skills }));

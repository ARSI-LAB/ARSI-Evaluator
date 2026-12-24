import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import type { DetectProject } from "./project-source.js";
import { fileInfo, pathEntries } from "./runtime-source.js";

export async function readProject(path: string) {
  const manifest = join(path, "pyproject.toml");
  if (!(await fileInfo(manifest))?.isFile()) return undefined;
  const { project } = parse(await readFile(manifest, "utf8"));
  if (!project || typeof project !== "object" || Array.isArray(project)) return undefined;
  const name = "name" in project ? project.name : undefined;
  const version = "version" in project ? project.version : undefined;
  if (typeof name === "string" && typeof version === "string") return { name, version };
}

export async function findPythonProject(command: string, env: NodeJS.ProcessEnv, detect: DetectProject) {
  for (const entry of await pathEntries([command], env)) {
    let path = dirname(await realpath(entry));
    for (let depth = 0; depth < 5 && path !== dirname(path); depth++, path = dirname(path)) {
      const found = await detect(path);
      if (found) return found;
    }
  }
}

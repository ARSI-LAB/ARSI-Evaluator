import { rcompare, valid } from "semver";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import type { DetectProject } from "./project-source.js";
import { fileInfo, pathEntries, unavailable } from "./runtime-source.js";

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

export async function latestPythonRelease(name: string, signal: AbortSignal, network?: NetworkAccess) {
  const index = network?.settings.sources.python.index ?? "https://pypi.org/simple";
  const response = await (network?.fetch ?? fetch)(index.replace(/\/+$/u, "") + "/" + name + "/", {
    headers: { accept: "text/html", "cache-control": "no-cache" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok)
    throw unavailable(name, "latest release lookup failed with HTTP " + response.status);
  const versions = Array.from(
    (await response.text()).matchAll(/<a\s+([^>]*)>([a-z0-9_]+)-(\d+\.\d+\.\d+)-[^<]+\.whl<\/a>/giu),
  ).flatMap(([, attributes, distribution, version]) =>
    distribution === name && version && valid(version) && !/data-yanked/iu.test(attributes ?? "") ? [version] : [],
  );
  const latest = versions.sort(rcompare)[0];
  if (!latest) throw unavailable(name, "no stable release in the configured Python index");
  return latest;
}

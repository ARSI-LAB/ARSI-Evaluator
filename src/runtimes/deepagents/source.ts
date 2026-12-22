import { readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rcompare, valid } from "semver";
import type { NetworkAccess } from "../../core/contracts/network.js";
import type { SourceInput } from "../shared/solver-source.js";
import { projectFiles, projectSource } from "../shared/project-source.js";
import { readProject } from "../shared/python-project.js";
import { fileInfo, unavailable } from "../shared/runtime-source.js";
import { inspect } from "./assets/resources.mjs";
import { buildDeepagents } from "./build.js";
import { freezeDeepagents } from "./lock.js";

async function latestDeepagents(signal: AbortSignal, network?: NetworkAccess) {
  const index = network?.settings.sources.python.index ?? "https://pypi.org/simple";
  const response = await (network?.fetch ?? fetch)(index.replace(/\/+$/u, "") + "/deepagents/", {
    headers: { accept: "text/html", "cache-control": "no-cache" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok)
    throw unavailable("deepagents", "latest release lookup failed with HTTP " + response.status);
  const versions = Array.from(
    (await response.text()).matchAll(/<a\s+([^>]*)>deepagents-(\d+\.\d+\.\d+)-[^<]+\.whl<\/a>/giu),
  ).flatMap(([, attributes, version]) =>
    version && valid(version) && !/data-yanked/iu.test(attributes ?? "") ? [version] : [],
  );
  const latest = versions.sort(rcompare)[0];
  if (!latest) throw unavailable("deepagents", "no stable release in the configured Python index");
  return latest;
}

function graph({ resources, directory }: SourceInput) {
  if (!resources) throw unavailable("deepagents", "Docker requires the resolved graph");
  return resolve(directory, resources);
}

export const deepagentsSource = projectSource({
  name: "deepagents",
  inspectResources: inspect,
  checkout: env => env.DEEPAGENTS_CHECKOUT,
  reuse: false,
  async detect(root) {
    if ((await fileInfo(root))?.isFile()) {
      const version = /^deepagents-([0-9][A-Za-z0-9.+!]*)-py\d+(?:\.py\d+)*-none-any\.whl$/u.exec(
        basename(root),
      )?.[1];
      if (version) return { kind: "package", version, path: root };
      return undefined;
    }
    const parent = await readProject(root);
    const project = parent?.name !== "deepagents" ? join(root, "libs/deepagents") : root;
    const python = project === root ? parent : await readProject(project);
    if (!python) return undefined;
    if (python.name === "deepagents")
      return { kind: "checkout", version: python.version, path: project, ...(project === root ? {} : { workspace: root }) };
  },
  async local(env, detect) {
    for (const environment of [env.VIRTUAL_ENV, env.CONDA_PREFIX]) {
      if (!environment) continue;
      const library = join(environment, "lib");
      const interpreters = (await fileInfo(library))?.isDirectory() ? await readdir(library) : [];
      const sites = [
        join(environment, "Lib/site-packages"),
        ...interpreters
          .filter((item) => /^python3\.\d+$/u.test(item))
          .map((item) => join(library, item, "site-packages")),
      ];
      for (const site of sites) {
        if (!(await fileInfo(site))?.isDirectory()) continue;
        for (const item of await readdir(site)) {
          const metadata = join(site, item, "direct_url.json");
          if (!/^deepagents-.*\.dist-info$/u.test(item) || !(await fileInfo(metadata))?.isFile()) continue;
          const { url, dir_info: directory } = JSON.parse(await readFile(metadata, "utf8"));
          if (typeof url === "string" && url.startsWith("file:") && directory?.editable === true) {
            const found = await detect(fileURLToPath(url));
            if (found) return found;
          }
        }
      }
    }
  },
  async inspect({ environment }) {
    return environment === "local" ? { reproducibility: "limited" } : {};
  },
  release: {
    latest: latestDeepagents,
    async freeze(request, version) {
      if (request.environment !== "docker") return {};
      const input = await freezeDeepagents(graph(request), version, undefined, request.signal, request.network);
      return { input };
    },
  },
  async freezeProject(request, found) {
    return request.environment === "docker"
      ? freezeDeepagents(graph(request), found.version, found, request.signal, request.network)
      : projectFiles(found, request.signal);
  },
  build: buildDeepagents,
});

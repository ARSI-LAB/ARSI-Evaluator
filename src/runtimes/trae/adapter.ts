import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { expectRecord } from "../../core/validation/input.js";
import { releaseMetadata } from "../shared/latest.js";
import { exactNpmVersion, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { TRAE_VERSION, traeRuntimeInstallation } from "./runtime.js";

const executableResources = ["traex-code-mode-host", "bdms/ld-musl.so.1", "bdms/traex-bdms-host",
  "dependencies/bfs", "dependencies/bwrap", "dependencies/rg", "dependencies/ugrep"];

function lockedFile(files: Record<string, unknown>[], url: string, source: string) {
  const matches = files.filter(item => item.url === url);
  const file = matches[0];
  if (matches.length !== 1 || !file || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256) ||
      typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0)
    throw unavailable("trae", "missing or invalid release artifact " + source);
  return { source, sha256: file.sha256, size: file.size };
}

export const adapter: NativeAdapter = {
  async latest(signal, network) {
    const template = JSON.parse(await readFile(new URL("./assets/release-lock.json", import.meta.url), { encoding: "utf8", signal }));
    const base = String(template.baseUrl);
    const release = await releaseMetadata("trae", base + "public/stable/latest.json", signal, network);
    if (release.channel !== "public" || release.release_channel !== "stable" || !Array.isArray(release.artifacts))
      throw unavailable("trae", "expected public stable CLI release");
    const version = exactNpmVersion(String(release.version), "trae");
    const files = release.artifacts.flatMap(item => {
      const asset = expectRecord(item, "TRAE artifact");
      return [asset, ...(Array.isArray(asset.sidecars) ? asset.sidecars.map(sidecar => expectRecord(sidecar, "TRAE sidecar")) : [])];
    });
    for (const [platform, slug, format, target] of [
      ["linux-x64", "linux-x86_64", "tar.gz", "traecli"],
      ["win32-x64", "windows-x86_64", "zip", "traecli.exe"],
    ] as const) {
      const filename = "traex-" + slug + "." + format;
      const source = "releases/" + version + "/" + filename;
      const bundle = files.find(item => item.url === base + source);
      if (bundle) {
        if (bundle.platform !== slug || bundle.filename !== filename || bundle.layout_version !== 1 || bundle.compression !== format)
          throw unavailable("trae", "unsupported release layout for " + filename);
        // Layout 1 includes the helper binaries and the platform dependencies.
        template.platforms[platform] = [{ ...lockedFile(files, base + source, source), target, layout: 1 }];
        continue;
      }
      // Legacy releases use separate gzip files and a pinned bubblewrap.
      for (const asset of template.platforms[platform]) {
        if (!asset.source.startsWith("releases/")) continue;
        const source = "releases/" + version + "/" + basename(asset.source);
        Object.assign(asset, lockedFile(files, base + source, source));
      }
    }
    return { version, assets: { "release-lock.json": { ...template, version } } };
  },
  releasePlatform: "linux/amd64",
  // A local executable can sit next to unrelated projects. Only package the known companions.
  resources: ["traecli-resources", ...executableResources, "traex-code-mode-host.exe", "bdms/libmetasecml.so",
    "bdms/metasecml.dll", "dependencies/rg.exe", "dependencies/LICENSE.search"],
  executableResources: [...executableResources, "traecli-resources/bwrap"],
  install: traeRuntimeInstallation,
  probe: { args: ["exec"], flags: ["--json", "--ephemeral"], mcp: true },
  version: TRAE_VERSION, executable: ["traecli", "trae", "traex"],
};

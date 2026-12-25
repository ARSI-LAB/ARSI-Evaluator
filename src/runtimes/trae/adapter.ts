import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { releaseMetadata } from "../shared/latest.js";
import { exactNpmVersion, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { TRAE_VERSION, traeRuntimeInstallation } from "./runtime.js";

const platforms = [
  ["linux-x64", "linux-x86_64", "tar.gz", "traecli"],
  ["win32-x64", "windows-x86_64", "zip", "traecli.exe"],
] as const;

const executableResources = ["traex-code-mode-host", "bdms/ld-musl.so.1", "bdms/traex-bdms-host",
  "dependencies/bfs", "dependencies/bwrap", "dependencies/rg", "dependencies/ugrep"];

async function bundled(signal: AbortSignal) {
  const raw = await readFile(new URL("./assets/release-lock.json", import.meta.url), { encoding: "utf8", signal });
  const template = expectRecord(JSON.parse(raw), "TRAE bundled release");
  return { baseUrl: String(template.baseUrl), layouts: expectRecord(template.platforms, "TRAE platforms") };
}

function checksum(file: Record<string, unknown> | undefined, name: string) {
  if (!file || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256) ||
      typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0)
    throw unavailable("trae", "missing or invalid release artifact " + name);
  return { size: file.size, sha256: file.sha256 };
}

// Only checksums travel in replay YAML. The adapter owns the CDN, filenames and extraction layout.
async function select(
  version: string, signal: AbortSignal,
  lookup: (name: string, bundle?: { platform: string; compression: string }) => Record<string, unknown> | undefined,
) {
  const { baseUrl, layouts } = await bundled(signal);
  const checksums: Record<string, ReturnType<typeof checksum>> = {};
  const archive = (name: string, file = lookup(name)) => {
    const info = checksum(file, name);
    checksums[name] = info;
    return { source: "releases/" + version + "/" + name, ...info };
  };
  const selected: Record<string, unknown[]> = {};
  for (const [platform, slug, format, target] of platforms) {
    const name = "traex-" + slug + "." + format;
    const bundle = lookup(name, { platform: slug, compression: format });
    if (bundle) {
      selected[platform] = [{ ...archive(name, bundle), target, layout: 1 }];
      continue;
    }
    // Older manifests list the executable and sidecars separately. Keep the pinned bubblewrap input.
    const legacy = layouts[platform];
    if (!Array.isArray(legacy)) throw unavailable("trae", "unknown platform " + platform);
    selected[platform] = legacy.map(item => {
      const asset = expectRecord(item, "TRAE asset");
      const source = String(asset.source);
      return source.startsWith("releases/") ? { ...asset, ...archive(basename(source)) } : asset;
    });
  }
  return { checksums, assets: { "release-lock.json": { version, baseUrl, platforms: selected } } };
}

export const adapter: NativeAdapter = {
  release: {
    async resolve(signal, network, requested) {
      const { baseUrl } = await bundled(signal);
      const path = requested ? "releases/" + exactNpmVersion(requested, "trae") + "/manifest.json" : "public/stable/latest.json";
      const metadata = await releaseMetadata("trae", baseUrl + path, signal, network);
      if (metadata.channel !== "public" || metadata.release_channel !== "stable" || !Array.isArray(metadata.artifacts))
        throw unavailable("trae", "expected public stable CLI release");
      const version = exactNpmVersion(String(metadata.version), "trae");
      if (requested && requested !== version) throw unavailable("trae", "manifest version differs from " + requested);
      const files = metadata.artifacts.flatMap(item => {
        const asset = expectRecord(item, "TRAE artifact");
        return [asset, ...(Array.isArray(asset.sidecars) ? asset.sidecars.map(sidecar => expectRecord(sidecar, "TRAE sidecar")) : [])];
      });
      const { checksums } = await select(version, signal, (name, bundle) => {
        const matches = files.filter(item => item.url === baseUrl + "releases/" + version + "/" + name);
        if (matches.length > 1) throw unavailable("trae", "duplicate release artifact " + name);
        const file = matches[0];
        if (file && bundle && (file.platform !== bundle.platform || file.filename !== name ||
            file.layout_version !== 1 || file.compression !== bundle.compression))
          throw unavailable("trae", "unsupported release layout for " + name);
        return file;
      });
      return { version, releaseLock: { version, checksums } };
    },
    async files(version, lock, signal) {
      rejectUnknown(lock, ["version", "checksums"], "trae.releaseLock");
      if (lock.version !== version) throw unavailable("trae", "release lock version mismatch");
      const records = expectRecord(lock.checksums, "TRAE checksums");
      const { checksums, assets } = await select(version, signal, name => {
        if (records[name] === undefined) return;
        const item = expectRecord(records[name], "TRAE " + name);
        rejectUnknown(item, ["sha256", "size"], "TRAE " + name);
        return item;
      });
      rejectUnknown(records, Object.keys(checksums), "TRAE checksums");
      return assets;
    },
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

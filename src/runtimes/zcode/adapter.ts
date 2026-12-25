import type { NetworkAccess } from "../../core/contracts/network.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { createHash } from "node:crypto";
import { githubRelease, releaseMetadata } from "../shared/latest.js";
import { exactNpmVersion, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { readZCodeSourceLock, ZCODE_ENTRY, zcodeRuntimeInstallation } from "./runtime.js";

const repo = "zai-org/ZCode";
const api = "https://api.github.com/repos/" + repo;
const commitId = /^[a-f0-9]{40}$/u;

async function cliVersion(commit: string, signal: AbortSignal, network?: NetworkAccess) {
  const file = "apps/zcode-cli/package.json";
  const url = (path: string) => network?.sourceUrl(path) ?? path;
  const fetch = network?.fetch ?? globalThis.fetch;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const headers = { "cache-control": "no-cache" };
  let response = await fetch(url("https://raw.githubusercontent.com/" + repo + "/" + commit + "/" + file),
    { signal: deadline, headers });
  // A raw CDN outage must not change the selected commit or restart the lookup budget.
  if (response.status >= 500 && response.status < 600) {
    await response.body?.cancel();
    deadline.throwIfAborted();
    response = await fetch(url(api + "/contents/" + file + "?ref=" + commit), {
      signal: deadline, headers: { ...headers, accept: "application/vnd.github.raw+json" },
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable("zcode", "cannot read the CLI manifest at " + commit + " (HTTP " + response.status + ")");
  }
  const cli = expectRecord(await response.json(), "zcode CLI manifest");
  return exactNpmVersion(String(cli.version), "zcode");
}

// Desktop tags and CLI versions are independent. Use the CLI manifest at the immutable
// release commit. A request for a specific CLI must not follow the /latest endpoint.
async function resolveCommit(signal: AbortSignal, network?: NetworkAccess, requested?: string) {
  const metadata = (url: string) => releaseMetadata("zcode", network?.sourceUrl(url) ?? url, signal, network);
  const releases = requested ? await publishedReleases(signal, network)
    : [{ tag_name: await githubRelease(repo, signal, network), target_commitish: undefined }];
  for (const { tag_name: tag, target_commitish: target } of releases) {
    if (typeof tag !== "string" || !/^v?\d+\.\d+\.\d+$/u.test(tag)) continue;
    const commit = typeof target === "string" && commitId.test(target)
      ? target : (await metadata(api + "/commits/" + tag)).sha;
    if (typeof commit !== "string" || !commitId.test(commit)) throw unavailable("zcode", "invalid GitHub release commit");
    const version = await cliVersion(commit, signal, network);
    if (!requested || requested === version) return { version, commit };
  }
  throw unavailable("zcode", "no published CLI mapping for " + requested + ". Use a previously exported runtime lock.");
}

async function publishedReleases(signal: AbortSignal, network?: NetworkAccess) {
  const url = api + "/releases?per_page=100";
  const response = await (network?.fetch ?? fetch)(network?.sourceUrl(url) ?? url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable("zcode", "cannot list releases (HTTP " + response.status + ")");
  }
  const entries: unknown = await response.json();
  if (!Array.isArray(entries)) throw unavailable("zcode", "invalid GitHub release list");
  return entries.map(item => expectRecord(item, "zcode release")).filter(item => !item.draft && !item.prerelease);
}

export const adapter: NativeAdapter = {
  release: {
    async resolve(signal, network, requested) {
      const { version, commit } = await resolveCommit(signal, network, requested);
      const github = network?.settings.sources.github.repository ?? "https://github.com";
      const archive = github === "https://github.com" ? "https://codeload.github.com/" + repo + "/tar.gz/" + commit
        : github + "/" + repo + "/archive/" + commit + ".tar.gz";
      const response = await (network?.fetch ?? fetch)(archive, { signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
      if (!response.ok || !response.body) throw unavailable("zcode", "source archive failed with HTTP " + response.status);
      const hash = createHash("sha256");
      for await (const chunk of response.body) hash.update(chunk);
      return { version, releaseLock: { cliVersion: version, commit, sha256: hash.digest("hex") } };
    },
    async files(version, lock) {
      rejectUnknown(lock, ["cliVersion", "commit", "sha256"], "zcode.releaseLock");
      if (lock.cliVersion !== version || typeof lock.commit !== "string" || !commitId.test(lock.commit) ||
          typeof lock.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(lock.sha256))
        throw unavailable("zcode", "invalid release lock for " + version);
      return { "source-lock.json": lock };
    },
  },
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  pinnedVersion: async signal => (await readZCodeSourceLock(signal)).cliVersion,
  // The CLI application owns --version. Its nested CLI package is versioned independently.
  project: "apps/zcode-cli",
  artifact: { entry: "zcode.cjs", required: "provider/zcode-builtin.json" },
  install: zcodeRuntimeInstallation,
  probe: { args: [], flags: ["--prompt", "--json", "--mode"] },
  checkoutOutputs: ["apps/zcode-cli/packages/cli/dist"],
  buildSystem: "pnpm", releaseBuildSystem: "pnpm",
  executable: ["zcode"], entry: ZCODE_ENTRY, checkout: ["pnpm-workspace.yaml", "pnpm-lock.yaml", "apps/zcode-cli/packages/cli/package.json"],
};

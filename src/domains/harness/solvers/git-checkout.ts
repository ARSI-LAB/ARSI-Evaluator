import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { lstat, mkdtemp, rename, rmdir, rm } from "node:fs/promises";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { safePart } from "./resource-files.js";
import type { NetworkSettings } from "../../../core/contracts/network.js";
import { networkEnvironment } from "../../../infrastructure/network/environment.js";

// Keep the Git child isolated from model credentials, global helpers and unrelated registries.
export function checkoutEnvironment(network?: NetworkSettings): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  if (network) {
    const host = networkEnvironment(network, "host");
    for (const [key, value] of Object.entries(host))
      if (/^(?:https?_proxy|no_proxy|git_config_(?:count|key_0|value_0))$/iu.test(key)) env[key] = value;
  }
  return env;
}

export async function checkout(
  raw: unknown,
  work: string,
  signal?: AbortSignal,
  project = false,
  network?: NetworkSettings,
  depth = 0,
): Promise<{ path: string; commit: string }> {
  signal?.throwIfAborted();
  if (depth > 8) throw new TypeError("Git submodule nesting limit exceeded");
  const item = expectRecord(raw, "git resource");
  rejectUnknown(item, ["git", "ref", "path", ...(project ? ["submodules"] : [])], "git resource");
  const url = URL.parse(expectNonEmptyString(item.git, "git"));
  const ref = expectNonEmptyString(item.ref, "git ref");
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !/^([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/u.test(ref) ||
    ref.includes("..")
  )
    throw new TypeError("Expected an HTTPS Git URL and explicit version");
  if (item.submodules !== undefined && typeof item.submodules !== "boolean")
    throw new TypeError("Expected boolean submodules");
  const parts =
    project && item.path === undefined
      ? []
      : expectNonEmptyString(item.path, "git path").split("/").map(safePart);
  const cwd = await mkdtemp(join(work, "repo-"));
  const git = async (...args: string[]) =>
    (
      await promisify(execFile)("git", args, {
        cwd,
        signal,
        timeout: 120000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: checkoutEnvironment(network),
      })
    ).stdout.trim();
  await git("init", "-q");
  await git("remote", "add", "origin", url.href);
  await git("fetch", "-q", "--depth=1", "--no-tags", "origin", ref);
  const commit = await git("rev-parse", "FETCH_HEAD^{commit}");
  await git("checkout", "-q", "--detach", commit);
  if (project) {
    const modules = (await git("ls-files", "--stage", "-z"))
      .split("\0")
      .filter((line) => line.startsWith("160000 "));
    if (modules.length && !item.submodules)
      throw new TypeError("Submodules require explicit submodules: true");
    if (modules.length) {
      if (!(await lstat(join(cwd, ".gitmodules"))).isFile())
        throw new TypeError("Expected regular .gitmodules");
      const config = await git(
        "config",
        "--no-includes",
        "-z",
        "--file",
        ".gitmodules",
        "--get-regexp",
        "^submodule\\..*\\.(path|url)$",
      );
      const entries = new Map<string, string>();
      for (const line of config.split("\0").filter(Boolean)) {
        const [key, value, extra] = line.split("\n");
        if (!key || !value || extra !== undefined || entries.has(key))
          throw new TypeError("Ambiguous submodule");
        entries.set(key, value);
      }
      for (const line of modules) {
        const match = /^160000 ([a-f0-9]{40}) 0\t([^\t\n\r]+)$/u.exec(line);
        if (!match) throw new TypeError("Invalid submodule path");
        const keys = [...entries.keys()].filter(
          (key) => key.endsWith(".path") && entries.get(key) === match[2],
        );
        if (keys.length !== 1) throw new TypeError("Missing or ambiguous submodule");
        const remote = entries.get(keys[0]!.slice(0, -5) + ".url");
        let target = cwd;
        for (const part of match[2]!.split("/")) {
          target = join(target, safePart(part));
          if (!(await lstat(target)).isDirectory()) throw new TypeError("Unsafe submodule path");
        }
        const sub = await checkout(
          { git: remote, ref: match[1], submodules: true },
          work,
          signal,
          true,
          network,
          depth + 1,
        );
        if (sub.commit !== match[1]) throw new Error("Unexpected submodule revision");
        await rmdir(target);
        await rename(sub.path, target);
      }
    }
    await rm(join(cwd, ".git"), { recursive: true, force: true });
  }
  let path = cwd;
  for (const part of parts) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new TypeError("Git resource symlink");
  }
  return { path, commit };
}

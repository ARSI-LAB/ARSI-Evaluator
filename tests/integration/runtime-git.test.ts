import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { resolveRuntimeProject } from "../../src/domains/harness/solvers/git-project.js";

it.skipIf(process.platform === "win32")(
  "pins the Git link even after upstream changes, rejects unsafe nested URLs and checks cached contents",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "git-project-"));
    try {
      vi.stubEnv("HOME", root);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const repository = async (name: string) => {
        const cwd = join(root, name);
        await mkdir(cwd);
        const git = (...args: string[]) =>
          execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
            cwd,
            encoding: "utf8",
          }).trim();
        git("init", "-q", "-b", "main");
        return git;
      };
      const dep = await repository("dep");
      const path = join(root, "dep", "message");
      await writeFile(path, "original");
      dep("add", "message");
      dep("commit", "-qm", "first");
      const expected = dep("rev-parse", "HEAD");
      await writeFile(path, "later");
      dep("commit", "-qam", "later");
      const project = await repository("project");
      const update = async (url: string) => {
        await writeFile(join(root, "project", ".gitmodules"),
          '[submodule "example"]\n  path = libs/child\n  url = ' + url + "\n");
        project("add", ".gitmodules");
        project("update-index", "--add", "--cacheinfo", "160000," + expected + ",libs/child");
        project("commit", "-qm", "pin");
        return project("rev-parse", "HEAD");
      };
      const invalid = await update("file:///forbidden");
      const commit = await update("https://example.invalid/dep");
      project("tag", "-a", "v1.0", "-m", "first release", commit);
      // Only redirect the two test remotes. Git performs real shallow fetches and checkouts.
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "git"), `#!/bin/sh
set -eu
test "$GIT_ALLOW_PROTOCOL" = https
root=$(dirname "$(dirname "$0")")
export GIT_ALLOW_PROTOCOL=file
exec "${gitPath}" -c "url.file://$root/.insteadOf=https://example.invalid/" "$@"
`, { mode: 0o700 });
      vi.stubEnv("PATH", bin + ":" + process.env.PATH);
      const spec = { git: "https://example.invalid/project", ref: "main" };
      await expect(resolveRuntimeProject({ repository: spec })).rejects.toThrow(/explicit submodules/);
      const run = async (ref: string, directory?: string) => {
        const runtime: Record<string, unknown> = { repository: { ...spec, submodules: true, ref, path: directory } };
        const sha = await resolveRuntimeProject(runtime);
        expect(runtime.repository).toBeUndefined();
        return { sha, path: String(runtime.path) };
      };
      const source = await run("main");
      expect(source.sha).toBe(commit);
      const child = join(source.path, "libs/child");
      expect(await readdir(child)).toEqual(["message"]);
      expect(await readFile(join(child, "message"), "utf8")).toBe("original");
      expect(await run(commit)).toEqual(source);
      const tagged = await run("v1.0", "libs/child");
      expect(tagged.sha).toBe(commit);
      expect(await readdir(tagged.path)).toEqual(["message"]);
      expect(await readFile(join(tagged.path, "message"), "utf8")).toBe("original");
      expect(await run(commit, "libs/child")).toEqual(tagged);
      await expect(run("main", "../outside")).rejects.toThrow();
      await writeFile(join(child, "message"), "changed");
      await expect(run(commit)).rejects.toThrow(/cache changed/);
      await expect(run(invalid)).rejects.toThrow(/HTTPS Git URL/);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);

import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AttemptKey } from "../contracts/result.js";
import { buildFileManifest, checkedPath } from "./artifacts.js";

/** The writer never receives the store path. Even an open fd cannot mutate a published copy. */
export async function workspace(target: string, key: AttemptKey) {
  const base = await mkdtemp(join(tmpdir(), "arsi-"));
  const root = join(base, "active", encodeURIComponent(key.attemptId).replaceAll(".", "%2E"));
  await mkdir(root, { recursive: true });
  await copyFile(join(target, "allocation.json"), join(root, "allocation.json")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const stable = join(base, "stable");
  await mkdir(stable);
  return {
    root, stable,
    async seal(prefix: string) {
      let directory: string;
      try { directory = await checkedPath(root, prefix); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      const entries = await buildFileManifest(directory, []);
      for (const { path } of entries.files) {
        const from = await checkedPath(directory, path);
        const to = join(stable, prefix, path);
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to, constants.COPYFILE_EXCL);
      }
    },
    async quarantine() {
      // Leave open handles and mount points intact. Only the private node-local pointer is persisted.
      const id = basename(base);
      await mkdir(join(base, "quarantine"));
      await writeFile(join(base, "quarantine", id + ".json"), JSON.stringify({ schemaVersion: 1, key, root }), { mode: 0o600 });
      return hostname() + "/" + id;
    },
    async publish(paths: readonly string[], uncertain: boolean) {
      for (const path of paths) {
        const from = await checkedPath(uncertain ? stable : root, path);
        const to = join(target, path);
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to, constants.COPYFILE_EXCL);
      }
      if (!uncertain) await rm(base, { recursive: true, force: true });
    },
  };
}

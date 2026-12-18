import { createHash, randomUUID } from "node:crypto";
import type { ResourceIdentity } from "../contracts/resources.js";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AttemptKey } from "../contracts/result.js";
import { buildFileManifest, checkedPath } from "./artifacts.js";

/** The writer never receives the store path. Even an open fd cannot mutate a published copy. */
export async function workspace(target: string, key: AttemptKey, parent?: string) {
  if (parent !== undefined) {
    if (!isAbsolute(parent)) throw new TypeError("Workspace root must be absolute");
    await mkdir(parent, { recursive: true, mode: 0o700 });
  }
  const base = await mkdtemp(join(parent ?? tmpdir(), "arsi-"));
  const root = join(base, "active", encodeURIComponent(key.attemptId).replaceAll(".", "%2E"));
  await mkdir(root, { recursive: true });
  await copyFile(join(target, "allocation.json"), join(root, "allocation.json")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const stable = join(base, "stable");
  await mkdir(stable);
  return {
    root, stable,
    // This node-only journal is never scanned as evidence. Keep the provider identifier
    // opaque. Recovery must still verify live identity through the provider.
    async record(resource: Pick<ResourceIdentity, "scope" | "ownership" | "provider" | "stage">, externalId: string) {
      const dir = join(base, "resource-state");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const identity: ResourceIdentity = {
        schemaVersion: 1, resourceId: randomUUID(), owner: key, ...resource,
        targetDigest: createHash("sha256").update(externalId).digest("hex"),
      };
      const entry = join(dir, identity.resourceId);
      await writeFile(entry + ".active", JSON.stringify(identity), { flag: "wx", mode: 0o600 });
      return { identity, finish: () => rename(entry + ".active", entry + ".released") };
    },
    async seal(prefix: string) {
      try { await checkedPath(root, prefix); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      const entries = await buildFileManifest(root, [], undefined, [], prefix);
      for (const { path } of entries.files) {
        const from = await checkedPath(root, path);
        const to = join(stable, path);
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

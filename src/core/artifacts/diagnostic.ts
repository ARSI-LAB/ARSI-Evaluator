import { createHash, randomUUID } from "node:crypto";
import { link, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FileManifest } from "../contracts/result.js";
import type { JsonValue } from "../contracts/task.js";
import type { RequestBudget } from "./request-observations.js";

// Only bound optional staging. The exclusive link and inventory publication
// must be ordered with commit and are never run by a detached writer.
const STAGING_TIMEOUT_MS = 250;

async function stage(directory: string, tmp: string, data: Buffer, signal: AbortSignal): Promise<boolean> {
  // Preserve headroom for the result, inventory and ordinary agent evidence.
  const space = await statfs(directory).catch(() => undefined);
  if (signal.aborted || (space && space.bsize > 0 && space.bavail * space.bsize < data.length + 8 * 1024 * 1024)) return false;
  try {
    await writeFile(tmp, data, { flag: "wx", mode: 0o600, signal });
    if (!signal.aborted) return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
  }
  // A late write can only touch this attempt's private, ignored staging file.
  await unlink(tmp).catch(() => {});
  return false;
}

/** Publish only immutable bytes, outside the mandatory collection groups. */
export async function publishDiagnostic(directory: string, files: FileManifest, kind: string,
  format: "json" | "jsonl", data: Buffer, budget?: RequestBudget): Promise<boolean> {
  if (!/^[a-z][a-z0-9-]{0,62}-observations$/u.test(kind) || budget?.backlogged) return false;
  const name = kind + "." + format;
  if ([...files.files, ...files.missing].some(item => item.path === name || item.kind === kind)) return false;
  const tmp = join(directory, ".evaluator-" + randomUUID() + ".tmp");
  let staged = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const abort = new AbortController();
    const staging = stage(directory, tmp, data, abort.signal);
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => {
        abort.abort();
        budget?.trackTimeout(staging);
        resolve(false);
      }, STAGING_TIMEOUT_MS);
    });
    staged = await Promise.race([staging, timeout]);
    clearTimeout(timer);
    if (!staged) return false;
    const sha256 = createHash("sha256").update(data).digest("hex");
    await link(tmp, join(directory, name));
    files.files.push({ path: name, size: data.length, sha256, kind, format, required: false });
    files.files.sort((a, b) => a.path.localeCompare(b.path));
    return true;
  } catch { return false; }
  finally {
    clearTimeout(timer);
    if (staged) await unlink(tmp).catch(() => {});
  }
}

/** Capture at the execution boundary. No callback can amend the evidence after stop(). */
export class OptionalDiagnostic {
  private source?: { kind: string; capture: () => JsonValue };
  private frozen?: { kind: string; data: Buffer };
  private failed = false;
  private closed = false;

  register(kind: string, capture: () => JsonValue): void {
    if (this.closed || this.source) return;
    this.source = { kind, capture };
  }

  stop(check: (value: JsonValue) => void): void {
    this.closed = true;
    if (!this.source) return;
    try {
      const value = this.source.capture();
      if (value === null) return;
      check(value);
      const data = Buffer.from(JSON.stringify(value) + "\n");
      if (data.length > 256 * 1024) this.failed = true;
      else this.frozen = { kind: this.source.kind, data };
    } catch { this.failed = true; }
  }

  async seal(directory: string, files: FileManifest, budget?: RequestBudget): Promise<boolean> {
    if (!this.frozen) return !this.failed;
    return publishDiagnostic(directory, files, this.frozen.kind, "json", this.frozen.data, budget);
  }
}

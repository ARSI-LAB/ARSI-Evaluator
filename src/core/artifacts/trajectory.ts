import type { ErrorCode } from "../errors/registry.js";
import { open, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { AtifRecorder, type AtifTrajectory } from "./atif.js";

import type { AttemptKey } from "../contracts/result.js";
import type { JsonValue } from "../contracts/task.js";

export class TrajectoryQueueOverflowError extends Error {
  readonly code: ErrorCode = "SOLVER_PROTOCOL_INVALID";

  constructor(maximumPending: number) {
    super(`trajectory queue capacity ${maximumPending} exceeded`);
    this.name = "TrajectoryQueueOverflowError";
  }
}

type CheckpointOwner = { uid: number; gid: number };

/** Readers see either the previous checkpoint or a complete new JSON document. */
export async function publishTrajectory(path: string, document: AtifTrajectory, owner?: CheckpointOwner): Promise<void> {
  const temporary = path + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(document) + "\n", "utf8");
      await handle.sync();
      if (owner) {
        // Only transfer the private inode created above. Never follow a replacement
        // path or make checkpoints world-readable for a live observer.
        const info = await handle.stat();
        if (info.isFile() && info.nlink === 1 && info.uid !== owner.uid) {
          try { await handle.chown(owner.uid, owner.gid); }
          catch (error) {
            // Some user namespaces cannot transfer ownership. Keep the original
            // 0600 checkpoint for the environment's normal end-of-session recovery.
            if (!(error instanceof Error) || !("code" in error) ||
                !["EPERM", "EACCES", "EINVAL", "ENOSYS", "ENOTSUP"].includes(String(error.code))) throw error;
          }
        }
      }
    } finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export class TrajectoryWriter {
  private readonly recorder: AtifRecorder;
  private dirty = false;
  private chain = Promise.resolve();
  private failed: unknown;
  private closed = false;
  private pending = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly path: string,
    key: AttemptKey,
    private readonly maximumPending = 256,
    agentName?: string,
    private readonly checkpointOwner?: CheckpointOwner,
  ) {
    this.recorder = new AtifRecorder(key, agentName);
    this.timer = setInterval(() => {
      void this.flush().catch(() => {});
    }, 1_000);
    this.timer.unref();
  }

  private async checkpoint(): Promise<void> {
    if (!this.dirty) return;
    await publishTrajectory(this.path, this.recorder.document, this.checkpointOwner);
    this.dirty = false;
  }

  append(type: string, data: JsonValue, durable = false, nativeEvent?: JsonValue): Promise<void> {
    return this.appendAt(type, data, undefined, durable, nativeEvent);
  }

  appendAt(type: string, data: JsonValue, timestamp: string | undefined, durable = false, nativeEvent?: JsonValue): Promise<void> {
    if (this.closed) return Promise.reject(new Error("trajectory writer is closed"));
    if (this.failed !== undefined) return Promise.reject(this.failed);
    if (this.pending >= this.maximumPending) {
      return Promise.reject(new TrajectoryQueueOverflowError(this.maximumPending));
    }
    const at = timestamp ?? new Date().toISOString();
    this.pending += 1;
    const write = this.chain.then(async () => {
      if (this.failed !== undefined) throw this.failed;
      this.recorder.append(type, data, at, timestamp !== undefined);
      if (nativeEvent !== undefined) (this.recorder.document.extra.native_events ??= []).push(nativeEvent);
      this.dirty = true;
      if (durable || type === "start" || type === "end" || type === "error") await this.checkpoint();
    });
    this.chain = write
      .catch(error => {
        this.failed = error;
      })
      .finally(() => {
        this.pending -= 1;
      });
    return write;
  }

  async flush(): Promise<void> {
    const write = this.chain.then(async () => {
      if (this.failed !== undefined) throw this.failed;
      await this.checkpoint();
    });
    this.chain = write.catch(error => { this.failed = error; });
    await write;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    await this.flush();
  }
}

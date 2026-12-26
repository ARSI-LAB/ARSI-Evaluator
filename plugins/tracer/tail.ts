import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** Forwards the latest atomically published ATIF checkpoint when its file changes. */
export class TrajectoryTailer {
  private polling = false;
  private previous = "";
  private lastWarning?: string;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly send: (lines: string[]) => Promise<void>,
    private readonly warn: (message: string, level?: "info" | "warning") => void,
    private readonly intervalMs = 500,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      this.inflight = this.poll().finally(() => { this.polling = false; });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Drain any active poll. Only the committed store may supply the final revision. */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.inflight;
  }

  private async poll(): Promise<void> {
    try {
      const expected = constants.O_NOFOLLOW ? undefined : await lstat(this.path, { bigint: true });
      if (expected && !expected.isFile()) throw new Error("expected a regular checkpoint");
      const handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat({ bigint: true });
        const { ino, mtimeNs, size } = info;
        // An atomic replacement between open and fstat can unlink this revision.
        // Skip the stale descriptor and pick up the new checkpoint on the next poll.
        if (info.nlink === 0n) return;
        if (!info.isFile() || info.nlink !== 1n || (expected && (ino !== expected.ino || info.dev !== expected.dev)))
          throw new Error("expected a private regular checkpoint");
        const signature = [ino, mtimeNs, size].join("/");
        if (this.previous === signature) { delete this.lastWarning; return; }
        // Large checkpoints go through the final inventory once. Do not repeatedly
        // parse or upload them from the evaluator process while the agent runs.
        if (size > 8n * 1024n * 1024n) { this.previous = signature; return; }
        const document: unknown = JSON.parse(await handle.readFile("utf8"));
        await this.send([JSON.stringify(document)]);
        this.previous = signature;
        delete this.lastWarning;
      } finally { await handle.close(); }
    } catch (error) {
      if (isMissing(error)) return;
      const message = describe(error);
      if (this.lastWarning !== message) this.warn(`cannot forward trajectory: ${message}`, "warning");
      this.lastWarning = message;
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

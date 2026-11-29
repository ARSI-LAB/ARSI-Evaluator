import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type MeasurementWindow<S> = <T>(run: () => Promise<T>, settings: S) => Promise<T>;

/** The worker waits for every collector before it starts measuring. */
export async function observeMeasurementWindow<T, S>(directory: string, signal: AbortSignal, window: MeasurementWindow<S>,
  settings: S, launch: (signal: AbortSignal) => Promise<T>): Promise<T> {
  await mkdir(directory);
  const controller = new AbortController(), active = AbortSignal.any([signal, controller.signal]);
  let finished = false;
  const bridge = launch(active).finally(() => { finished = true; });
  // A failure before warmup completes can precede the first marker poll.
  void bridge.catch(() => {});
  async function waitFor(name: string) {
    for (;;) {
      active.throwIfAborted();
      try { await access(join(directory, name)); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (finished) {
        await bridge;
        // The bridge can publish the marker between access() and completion.
        await access(join(directory, name)).catch(() => { throw new Error("Missing measurement marker: " + name); });
        return;
      }
      await delay(15, undefined, { signal: active });
    }
  }
  try {
    await waitFor("start");
    await window(async () => {
      await writeFile(join(directory, "ready"), "", { flag: "wx" });
      await waitFor("end");
    }, settings);
    return await bridge;
  } finally {
    controller.abort();
    await bridge.catch(() => {});
  }
}

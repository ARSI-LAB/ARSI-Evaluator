import type { ResourceScopeManager } from "../../core/contracts/resources.js";
import { operationResources } from "../../core/resources/scope.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { agentXAssets } from "./runtime.js";

import type { ProfileNode } from "./profile-node.js";

type Sampling = {
  node?: ProfileNode;
  resources?: ResourceScopeManager | undefined;
  destination: string; preset?: string; devices?: number[]; localHost?: boolean; signal: AbortSignal;
  nodeMetrics?: { endpoint: string; names: string[] };
};

export async function captureServiceSamples<T>(python: string, options: Sampling, measure: () => Promise<T>,
  stopService?: () => Promise<void>) {
  const { destination, preset, devices, nodeMetrics, signal } = options;
  signal.throwIfAborted();
  const config = { destination, preset, devices, nodeMetrics, localHost: options.localHost };
  const scope = operationResources(signal, options.resources);
  const sampling = await scope.acquire({
    key: "device-sampler", ownership: "owned",
    async create() {
      const child = options.node?.sample(python, config) ?? spawn(python, ["-B", join(agentXAssets, "service_sampler.py"),
        JSON.stringify(config)], { windowsHide: true, stdio: "pipe" });
      child.stdin.on("error", () => { /* The exit event reports a failed handshake. */ });
      const closed = once(child, "close");
      return { child, closed };
    },
    cleanup: {
      async stop({ child }) { if (!child.stdin.writableEnded) child.stdin.end(); },
      async confirm({ closed }) { await closed; },
    },
  });
  const { child, closed } = sampling.value;
  // Drain stderr while waiting for the readiness handshake and final summary.
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", text => { diagnostic = (diagnostic + text).slice(-4096); });
  const stop = () => { void sampling.release().catch(() => { /* Re-observed in finally. */ }); };
  signal.addEventListener("abort", stop, { once: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    const ready = await Promise.race([lines.next(), closed.then(() => ({ value: undefined }))]);
    signal.throwIfAborted();
    if (ready.value !== "ready") throw new Error("AgentX diagnostic collector failed to start: " + diagnostic);
    let measurement: T;
    try {
      measurement = await measure();
    } finally {
      stop();
      // Stop both recorders at the replay boundary. CANN may spend minutes exporting afterwards.
      await stopService?.();
    }
    const summary = await lines.next();
    const [code] = await closed;
    signal.throwIfAborted();
    if (code !== 0 || !summary.value) throw new Error("AgentX diagnostic collector failed: " + diagnostic);
    const evidence: Record<string, unknown> = JSON.parse(summary.value);
    return { measurement, evidence };
  } finally {
    signal.removeEventListener("abort", stop);
    await sampling.release();
  }
}

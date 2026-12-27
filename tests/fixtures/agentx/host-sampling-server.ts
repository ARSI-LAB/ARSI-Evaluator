import { createServer } from "node:net";
import { vi } from "vitest";
import type { HostNpuTarget } from "../../../src/runtimes/agentx/host-telemetry.js";

export async function startHostSamplingServer(
  target: HostNpuTarget,
  reply: (request: Record<string, unknown>) => "pong" | "ready" | "finished",
) {
  const server = createServer(socket => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let boundary: number;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, boundary)) as Record<string, unknown>;
        buffer = buffer.slice(boundary + 1);
        socket.write(JSON.stringify({ schemaVersion: 1, type: reply(request), targets: [target] }) + "\n");
      }
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  vi.stubEnv("EVALUATOR_HOST_TELEMETRY_ADDRESS", `127.0.0.1:${address.port}`);
  vi.stubEnv("EVALUATOR_HOST_TELEMETRY_TOKEN", "fixture-token");
  return server;
}

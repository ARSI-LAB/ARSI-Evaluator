import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { loadNetworkConfig } from "../../src/config/network.js";
import { NetworkRuntime } from "../../src/infrastructure/network/runtime.js";

test("downloads use the environment proxy instead of YAML routes and noProxy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "network-env-proxy-"));
  const requests: string[] = [];
  const proxy = createServer((request, response) => { requests.push(request.url ?? ""); response.end("downloaded"); });
  let runtime: NetworkRuntime | undefined;
  try {
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy port");
    const path = join(directory, "network.yaml");
    await writeFile(path, "proxy:\n  http: http://127.0.0.1:1\n  noProxy: [source.invalid]\n  overrides:\n    host: null\n");
    const document = await loadNetworkConfig(path, { HTTP_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: "localhost" });
    runtime = new NetworkRuntime(document);
    const response = await runtime.fetch("http://source.invalid/fixture", { signal: AbortSignal.timeout(5000) });
    expect(await response.text()).toBe("downloaded");
    expect(requests).toEqual(["http://source.invalid/fixture"]);
    const installer = runtime.environment("build", { HTTP_PROXY: "http://stale.test", HF_ENDPOINT: "https://stale.test" });
    expect(installer.HTTP_PROXY).toBe(`http://127.0.0.1:${address.port}`);
    expect(installer.http_proxy).toBe(installer.HTTP_PROXY);
  } finally {
    await runtime?.dispose();
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("Toolbox preflight and install commands use the build network without printing credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toolbox-build-"));
  try {
    const path = join(directory, "network.yaml");
    await writeFile(path, JSON.stringify({
      docker: { buildNetwork: "host" },
      proxy: { overrides: { host: null, build: { https: "${BUILD_PROXY}" } } },
      sources: { npm: { registry: "https://registry.example.test/npm" }, apt: { debian: "https://apt.example.test/debian" } },
    }));
    const script = fileURLToPath(new URL("../../scripts/network/bootstrap.mjs", import.meta.url));
    const env = { EVALUATOR_NETWORK_CONFIG: path, BUILD_PROXY: "http://user:fixture@build.test:8080",
      PATH: directory, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) };
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [script, ...args], { env, windowsHide: true });
    const plan = await run("--toolbox-network");
    expect(plan.stdout.trim()).toMatch(/^host [0-9a-f]{64}$/);
    expect(plan.stderr).toBe("");
    const command = [process.execPath, "-e", "console.log(JSON.stringify([process.env.HTTPS_PROXY, process.env.npm_config_registry]))"];
    expect(JSON.parse((await run("--build", "--", ...command)).stdout)).toEqual([env.BUILD_PROXY, "https://registry.example.test/npm"]);
    expect(JSON.parse((await run("--", ...command)).stdout)).toEqual(["", "https://registry.example.test/npm"]);
    if (process.platform !== "win32") {
      // Capture the APT recipe without applying it to the machine running the tests.
      await writeFile(join(directory, "sh"), '#!/bin/sh\nprintf "%s" "$2"\n', { mode: 0o755 });
      const apt = await run("--build-apt", "--", "apt-get", "update");
      expect(apt.stdout).toContain("https://apt.example.test/debian");
      expect(apt.stdout).not.toContain("user:fixture");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the dependency-free bootstrap forwards environment overrides to its child", async () => {
  const directory = await mkdtemp(join(tmpdir(), "network-env-bootstrap-"));
  try {
    const path = join(directory, "network.yaml");
    await writeFile(path, "proxy:\n  https: http://yaml.test\nsources:\n  huggingface: https://yaml.test\n  python:\n    index: https://yaml.test/simple\n");
    const { stdout } = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../../scripts/network/bootstrap.mjs", import.meta.url)), "--network", path, "--", process.execPath,
      "--eval", "console.log(JSON.stringify({proxy:process.env.HTTPS_PROXY,hub:process.env.HF_ENDPOINT,index:process.env.PIP_INDEX_URL}))",
    ], { env: { ...process.env, HTTPS_PROXY: "http://env.test", HF_ENDPOINT: "https://env.test", UV_DEFAULT_INDEX: "https://env.test/simple" }, timeout: 10000, windowsHide: true });
    expect(JSON.parse(stdout)).toEqual({ proxy: "http://env.test", hub: "https://env.test", index: "https://env.test/simple" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

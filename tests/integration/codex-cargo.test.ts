import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { createNativeRuntimeProvider } from "../../src/runtimes/shared/native-solver-source.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";

const build = [{ executable: "cargo", cwd: "codex-rs", args: ["build", "--locked", "--release", "--bin", "codex", "--features", "custom"] }];

test("standard Codex checkout prepares Rust before running a user Cargo command", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-cargo-"));
  const workspace = join(root, "codex-rs");
  const provider = createNativeRuntimeProvider("codex", { path: root, build }, {
    environmentName: "docker", configDirectory: root, services: {}, resolvePath: String,
  }, {});
  try {
    await mkdir(join(workspace, "cli/src"), { recursive: true });
    await writeFile(join(workspace, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\nprofile = "minimal"\n');
    await writeFile(join(workspace, "Cargo.toml"), '[workspace]\nmembers = ["cli"]\nresolver = "2"\n');
    await writeFile(join(workspace, "Cargo.lock"), 'version = 4\n[[package]]\nname = "codex"\nversion = "0.1.0"\n');
    await writeFile(join(workspace, "cli/Cargo.toml"), '[package]\nname = "codex"\nversion = "0.1.0"\nedition = "2021"\n[features]\ncustom = []\n');
    await writeFile(join(workspace, "cli/src/main.rs"), `
      #[cfg(not(feature = "custom"))] compile_error!("expected custom build");
      fn main() {
        let arg = std::env::args().nth(1).unwrap_or_default();
        println!("{}", match arg.as_str() { "--version" => "codex 0.1.0", "mcp" => "[]", _ => "--json --ephemeral" });
      }
    `);
    const signal = AbortSignal.timeout(580_000);
    const installation = await provider.runtimeInstallation!(signal);
    const plan = installation.files.find(file => file.target === "selection.json")!;
    expect(JSON.parse(await readFile(plan.source, "utf8"))).toMatchObject({ kind: "checkout", build });
    const { prepareCheckout } = await import(new URL("../../src/runtimes/codex/assets/build-checkout.mjs", import.meta.url).href);
    const childEnv = { HOME: root, PATH: "/usr/bin" };
    const calls: string[] = [];
    const run = (command: string) => calls.push(command);
    await prepareCheckout({ root, childEnv, run, build: [{ executable: "node" }], docker: true });
    expect(calls).toEqual([]);
    await prepareCheckout({ root, childEnv, run, build, docker: true });
    expect(calls).toEqual(["curl", "sh"]);
    expect(childEnv.PATH.startsWith(join(root, ".cargo/bin") + ":")).toBe(true);
    if (process.env.EVALUATOR_TEST_CARGO_DOCKER === "1") {
      const docker = new DockerRuntime((args, options) => runDockerCommand("docker", args, options));
      await docker.prepare(PINNED_NODE_IMAGE, [], signal, undefined, undefined, installation);
    }
  } finally {
    await provider.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 600_000);

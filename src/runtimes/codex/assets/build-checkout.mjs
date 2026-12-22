import { join } from "node:path";
import { mkdir, copyFile, rm } from "node:fs/promises";
import { homedir } from "node:os";

// Use the same Rust toolchain for a Cargo override and the default build.
// A custom build runs with a temporary HOME, separate from the installer's.
export async function prepareCheckout({ root, run, childEnv, build, docker }) {
  if (build && !build.some(step => step.executable === "cargo")) return;
  if (!docker) return;
  const bootstrap = join(root, "rustup-init.sh");
  const home = childEnv.HOME || homedir();
  childEnv.CARGO_HOME = join(home, ".cargo");
  childEnv.RUSTUP_HOME = join(home, ".rustup");
  try {
    run("curl", ["--proto", "=https", "--tlsv1.2", "-fsSL", "https://sh.rustup.rs", "-o", bootstrap]);
    run("sh", [bootstrap, "-y", "--profile", "minimal", "--default-toolchain", "none", "--no-modify-path"]);
  } finally {
    await rm(bootstrap, { force: true });
  }
  childEnv.PATH = join(childEnv.CARGO_HOME, "bin") + ":" + childEnv.PATH;
}

export async function buildCheckout({ root, checkout, win, run, custom, checkedPath }) {
  const filename = "codex" + (win ? ".exe" : "");
  const workspace = join(checkout, "codex-rs");
  if (!custom) run("cargo", ["build", "--locked", "--release", "--bin", "codex"], workspace);
  await mkdir(join(root, "built"), { recursive: true });
  await copyFile(await checkedPath(checkout, join(workspace, "target", "release", filename)), join(root, "built", filename));
  await rm(checkout, { recursive: true, force: true });
  return { entry: `built/${filename}`, native: true };
}

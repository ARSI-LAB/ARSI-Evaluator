# Installation and Deployment

Build Evaluator from source and register the `arsi-evaluator` command to run experiments from any directory. For a Linux server, you can also run the CLI in a management container.

> English | [中文](./installation.zh-CN.md)

[Project home](../../README.md) · [User guide](README.md)

## Install from Source

### 1. Set Up Your Environment

You need Node.js 24.x (24.22.1 or later), Git, and pnpm. We recommend pnpm 11.22.0 for new installations.

If pnpm is already installed and its global bin directory is on your `PATH`, skip to step 2. If only the global bin directory needs configuring, run just `pnpm setup`.

```bash
npm install -g pnpm@11.22.0
pnpm setup
```

After running `pnpm setup`, reopen your terminal.

The repository pins `pnpm@11.22.0` in [package.json](../../package.json). You can keep your existing pnpm installation. When you run pnpm in the repository, it may automatically download and switch to the pinned version. Run `pnpm --version` outside and inside the repository to check which version is active.

### 2. Install the CLI

If you already cloned the repository, start with `pnpm install --frozen-lockfile` in the repository root.

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git arsi-evaluator
cd arsi-evaluator
pnpm install --frozen-lockfile
pnpm add -g .
arsi-evaluator --help
```

The help output confirms installation. You can skip `pnpm build`. The global command registered by `pnpm add -g .` links to the local repository, so keep the directory and its dependencies in place.

Top-level `--help` lists command purposes. Use `arsi-evaluator run --help` for run parameters, or `arsi-evaluator cleanup images --help` for nested commands. Each command describes its arguments and options.

After updating the source, run `pnpm install --frozen-lockfile` again. When using WSL, install and run in the same WSL environment.

## Register the Global CLI

If `pnpm add -g .` reports a missing global bin directory or your shell cannot find `arsi-evaluator`, run `pnpm bin -g`. If it prints a directory, check that the directory is on your current shell's `PATH`. If the directory is not configured, run `pnpm setup` and reopen the terminal. Return to the repository root and retry `pnpm add -g .` and `arsi-evaluator --help`.

## Troubleshoot Installation

- **Download failures**. Check that your terminal can reach the npm registry and GitHub. Switching pnpm versions for the first time may also require network access. Configure any required proxies for pnpm and Git before installation. Evaluator's `--network` option only applies when running Evaluator.
- **Missing `libatomic.so.1` on Linux**. If the error occurs when pnpm switches versions, try running `npm install -g pnpm@11.22.0` outside the repository. If the library is still missing, install your distribution's runtime package (`libatomic1` on Ubuntu and Debian).

## Run from Any Directory

Choose an experiment from the [configuration guide](config.md). For agent tasks, set the model variables referenced in the YAML. For load tests, start the inference service and configure the load host. For existing kernels, prepare the manifest, Python and NPU. No model key is required for kernels. Preview the resolved settings with `inspect`.

```bash
arsi-evaluator inspect '/path/to/config.yaml'
arsi-evaluator doctor '/path/to/config.yaml'
arsi-evaluator run '/path/to/config.yaml'
```

Relative paths in YAML are based on the configuration file's directory. Use an absolute path for `--patch`. Prepare Docker or other requirements using the relevant [scenario guide](README.md).

## Run in the Management Container (Linux Servers)

If the host already has Docker, use the management container to install and run Evaluator without installing Node.js or other dependencies on the host. See the [management container guide](deployment/container-toolbox.md).

## Local Runtime Cache and Windows Path Length

On Windows, the default Runtime cache is `%LOCALAPPDATA%\arsi\r`. If Windows reports `WinError 206`, set a shorter cache path and retry:

```powershell
$env:EVALUATOR_RUNTIME_CACHE_DIR = "D:\ae"
arsi-evaluator run "D:\experiments\config.yaml"
```

When a local run needs Bash on Windows, use `ARSI_EVALUATOR_BASH_PATH` to specify the absolute path to a native `bash.exe`, such as the one installed with Git for Windows.

For other installation or runtime issues, see the [FAQ](faq/README.md).

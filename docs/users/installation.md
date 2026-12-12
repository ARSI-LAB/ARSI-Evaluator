# Installation and Deployment

> English | [中文](./installation.zh-CN.md)

[Project home](../../README.md) · [User guide](README.md)

## Install from Source

You need Git and internet access. You don't need to preinstall Node.js, pnpm, Docker, or Python. No model key is required.

### Linux, WSL, and macOS

Use Bash, curl, tar, and either sha256sum or shasum. In WSL, clone, install, and run Evaluator in the same Linux distribution.

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
cd ARSI-Evaluator
bash scripts/installer/install.sh
```

### Windows x64

```powershell
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
Set-Location ARSI-Evaluator
.\scripts\installer\install.ps1
```

### Verify the installation

Open a new terminal and run `arsi-evaluator --help` to see the available commands. Run `arsi-evaluator benchmark list` to list available benchmarks.

The installer downloads and verifies Node.js 24.22.1, builds Evaluator with pnpm 11.22.0 in a temporary directory, and installs production dependencies from the lockfile. Evaluator uses its own copy of Node.js. Individual experiments may require Python, SSH, Docker, or an accelerator.

Linux x64 is the required CI platform. Windows x64, macOS and Linux ARM64 have bootstrap archives with varying test coverage.

## Manage the CLI

The default prefix is `~/.arsi-evaluator` on Unix and `%LOCALAPPDATA%\arsi-evaluator` on Windows. The launcher in `bin` uses the only active program under `installation`. You can remove the checkout and clone again for updates. Uninstall works offline without the checkout. Keep experiment files outside the program directory.

| Operation | Bash | PowerShell |
| --- | --- | --- |
| Custom prefix | `bash scripts/installer/install.sh --prefix /path/to/app` | `./scripts/installer/install.ps1 -Prefix D:\Apps\Evaluator` |
| Manage PATH yourself | `bash scripts/installer/install.sh --no-modify-path` | `./scripts/installer/install.ps1 -NoModifyPath` |
| Force rebuild | `bash scripts/installer/install.sh --force` | `./scripts/installer/install.ps1 -Force` |
| Uninstall | `arsi-evaluator uninstall` | `arsi-evaluator uninstall` |

Reuse the same prefix for updates or reinstallation. To uninstall, run the command from the target installation’s `bin` directory without a prefix option. The prompt defaults to cancel. Use `arsi-evaluator uninstall --yes` for automation. Close other sessions first. Source and container builds cannot uninstall themselves.

Put its `bin` on PATH if managing it manually. Check for old global links with `type -a arsi-evaluator` or `Get-Command arsi-evaluator -All`.

Finish running experiments before upgrading. Run `git pull --ff-only` in a clean checkout and repeat the installation. To install a previous revision, run `git fetch --tags`, then `git switch --detach <tag-or-commit>` and reinstall. Use the original instructions for revisions predating the installer. A source change triggers a rebuild even if the package version stays the same. Allow space for a temporary build alongside the active installation. Retry after interruption to recover an unfinished replacement. Inspect lock ownership before intervening.

Upgrades and removal preserve user settings, results and Solver Runtime caches. Select Agent versions per experiment. Use `EVALUATOR_NODE_MIRROR` for a Node mirror with matching checksums. See [network deployment](deployment/network.md) for other downloads.

When `output.directory` is omitted, runs go to `<prefix>/results/` alongside `installation/`. On upgrade or removal, the installer moves an older `installation/app/results/` directory there. If the destination exists, it uses `results-recovered/`, then `results-recovered-2/`, and so on. Older uninstallers lack this safeguard. Reinstall with the updated script or back up old runs before using an older uninstaller.

Copy the YAML from `installation/app/playbook` to your experiment directory. Keep custom output paths outside `installation/`. Evaluator installs the [AgentBundle](https://github.com/ARSI-LAB/agentbundle) SDK. Supply the Bundle for each experiment separately. For local `workbuddy-office-pi.yaml`, set `AGENT_BUNDLE_PATH` to the absolute path of your Pi Bundle. Managed Ray resolves `./bundles/<name>` relative to the YAML file, for example `./bundles/dsh-deepswe/bundle.yaml`. Use a dedicated `bundles/` directory because the cluster mounts that entire directory read-only.

Local Ray deployments keep their configuration, certificates and results under `ray-local/` in the installation prefix. The CLI reads the local gateway certificate and submission token from `ray-local/security/` by default. Keep the token private. These files survive upgrades and removal. Finish active Ray Jobs before upgrading. The next managed launch checks the deployment fingerprint and updates the image and services when necessary.

For repeated installs, set `EVALUATOR_INSTALL_CACHE_DIR` to a trusted absolute path outside the checkout and installation prefix. The installer reuses Node archives, npm downloads and the pnpm store. It still verifies checksums and uses frozen installs. You own this external cache and uninstalling leaves it intact. By default these downloads stay in temporary storage and are cleaned up after installation.

## Development checkout

Supply your own Node.js and pnpm. The reference environment uses Node.js 24.22.1 and pnpm 11.22.0. Other environments are best effort. Missing capabilities still fail.

```bash
pnpm install --frozen-lockfile
pnpm check:install-dependencies
pnpm dev benchmark list
pnpm dev run experiment.yaml
```

The install lifecycle builds automatically. Optional `pnpm add -g .` registers a development link requiring the checkout and its dependencies. Running `pnpm dev` leaves the managed installation intact.

## Run from Any Directory

Follow the [quick start](quick-start.md) to prepare your configuration and model variables, then run:

```bash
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

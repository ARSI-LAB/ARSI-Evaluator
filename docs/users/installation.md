# Installation and Deployment

> English | [中文](./installation.zh-CN.md)

[Project home](../../README.md) · [User guide](README.md)

## Install from Source

Clone the repository with Git. On Linux, WSL or macOS, prepare Bash, curl, tar and sha256sum or shasum. Windows x64 uses PowerShell. The installer downloads and verifies a private Node.js 24.22.1 distribution, builds with pnpm 11.22.0 and installs locked production dependencies. You do not need system Node.js, pnpm, Python, Docker or a model key for the basic CLI.

```bash
git clone https://github.com/ARSI-LAB/ARSI-Evaluator.git
cd ARSI-Evaluator
bash install.sh
```

On Windows run `./install.ps1` in the cloned repository. Open a new terminal, run `arsi-evaluator doctor --installation --json` and check for `"mode":"managed"` and `"result":"PASS"`. Run `arsi-evaluator benchmark list` to list available benchmarks. Experiments may require Python, SSH, Docker or hardware.

Linux x64 is the required CI platform. Windows x64, macOS and Linux ARM64 have bootstrap archives with varying test coverage. In WSL, clone, install and run within the same Linux distribution.

## Manage the CLI

The default prefix is `~/.arsi-evaluator` on Unix and `%LOCALAPPDATA%\arsi-evaluator` on Windows. The launcher in `bin` uses the only active program under `installation`. You can remove the checkout and clone again for updates and removal. Keep experiment files outside the program directory.

| Operation | Bash | PowerShell |
| --- | --- | --- |
| Custom prefix | `bash install.sh --prefix /path/to/app` | `./install.ps1 -Prefix D:\Apps\Evaluator` |
| Manage PATH yourself | `bash install.sh --no-modify-path` | `./install.ps1 -NoModifyPath` |
| Force rebuild | `bash install.sh --force` | `./install.ps1 -Force` |
| Uninstall | `bash uninstall.sh` | `./uninstall.ps1` |

Reuse the same prefix for all operations. Put its `bin` on PATH if managing it manually. Check for old global links with `type -a arsi-evaluator` or `Get-Command arsi-evaluator -All`.

Finish running experiments before upgrading. Run `git pull --ff-only` in a clean checkout and repeat the installation. To install a previous revision, run `git fetch --tags`, then `git switch --detach <tag-or-commit>` and reinstall. Use the original instructions for revisions predating the installer. A source change triggers a rebuild even if the package version stays the same. Allow space for a temporary build alongside the active installation. Retry after interruption to recover an unfinished replacement. Inspect lock ownership before intervening.

Upgrades and removal preserve user settings, results and Solver Runtime caches. Select Agent versions per experiment. Use `EVALUATOR_NODE_MIRROR` for a Node mirror with matching checksums. See [network deployment](deployment/network.md) for other downloads.

Copy editable Playbooks from `installation/app/playbook` to your experiment directory and set the output path there. Copy referenced Bundles and adjust relative paths as needed. The included `workbuddy-office-pi.yaml` uses a bundled Office guidance package. It does not include the external Office tools referenced by older examples. Supply the original Bundle and check its version to reproduce earlier experiments.

Local Ray deployments keep their configuration, certificates and results under `ray-local/` in the installation prefix. They survive upgrades and removal. Finish active Ray Jobs before upgrading. The next managed launch checks the deployment fingerprint and updates the image and services when necessary.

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

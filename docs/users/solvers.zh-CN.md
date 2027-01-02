# 选择 Solver 和模型服务

> [English](./solvers.md) | 中文

本页讲 `harness` 如何选择模型和作答工具。题库决定任务和判分规则，`evaluation.solver` 决定谁来作答。第一次可用默认的 SimpleAgent。要压测服务，请看[推理负载配置](benchmarks/inference-workloads.zh-CN.md)。要测已有算子，请看[算子指南](benchmarks/kernel-npu.zh-CN.md)。

按名称选择 Skill、插件、MCP 服务或子 Agent 的方法，见[资源启停](resource-activation.zh-CN.md)。

| 我想做什么 | 从这里开始 |
| --- | --- |
| 第一次答题，或换成其他 Agent | [选哪一种 Solver](#选哪一种-solver) · [SimpleAgent](#simpleagent基于-pi) |
| 设置 API、独立裁判或订阅登录 | [模型服务与独立裁判](#模型服务与独立裁判) · [官方登录](native-auth.zh-CN.md) |
| 运行 Codex、Claude Code 或本机程序 | [Codex](#使用-codex) · [Claude Code](#使用-claude-code) · [选择来源](#选择运行时来源) |
| 加载 Skill、插件或子 Agent | [原生资源](#原生-harness-资源) · [工具权限](#控制工具和网页访问) |

## 凭据与资源边界

服务的 `api_key` 只写环境变量引用，如 `${MODEL_API_KEY}`。订阅登录使用 `auth: native`，由官方程序在求解时使用。不要复制整个登录目录，也不要把认证内容写入构建参数、资源文件或源码。目录和列表会拦截已知登录文件名，但无法识别任意改名或嵌入代码的密钥。

即使通过环境变量传入，`base_url` 也不能包含用户名、密码或认证查询参数。允许 `?api-version=2026` 等普通参数。SDK 的 `collectCredentialReferences` 检查可回放配置并返回变量名，不读取变量值。源码快照和资源检查覆盖 Claude 的 `oauth.dpapi` 及 Kimi 登录目录中的 `device_id`。

Pi 和 SimpleAgent 的 `pi.skills` 可以声明文件或目录。例如 `["./tools"]` 会发现 `tools/direct.md` 和 `tools/audit/SKILL.md`。含 `SKILL.md` 的目录只作为一个 Skill，其下参考文档不会被单独加载。发现过程遵循 `.gitignore`、`.ignore` 和 `.fdignore`。SDK 会在发布缓存前向校验回调提供相对路径，包括禁用插件中的 Skill。清单、设置和 `dependencies.lock` 支持带 UTF-8 BOM 的 JSON。文件与 YAML 内联 MCP 名称不可重复，即使当前已禁用。

请将凭据放在工程目录和资源目录之外。源码快照排除本地 SSH 和 AWS 状态，拒绝受版本控制的敏感输入。资源列表和目录都会拒绝 `id_ecdsa`、`_netrc` 等私有附件。Pi 和 SimpleAgent 的 MCP 地址不能含凭据、查询参数或片段。请先生成插件清单声明的入口文件再选用插件。禁用的资源也会接受检查。

内置 Solver 解析自身的运行时和资源字段。外部 Cordis Solver 自行解释整个配置，包括 `resources` 等同名字段。构建源码工程时用 `executable: ./build.sh` 调用命令工作目录中的脚本，裸命令名按 PATH 查找。

SDK 调用方可通过 `solverArgumentKind` 区分解释器入口脚本和字面参数，用 `solverResourceFormat.resourceLocation` 将资源标识映射到快照路径。`resolveSolverResources` 的最后一个可选回调在发布资源缓存前检查包含禁用项的完整清单，抛出异常即可拒绝发布。

选择 `services.<name>.auth: native` 时，Solver 使用官方登录，省略 `base_url`、`api_key`、`api`、`provider` 和 `gateway`。详见[原生订阅登录](native-auth.zh-CN.md)。

## 避免重复覆盖原生设置

Codex 的推理强度和上下文设置可以来自服务，也可以来自原生配置。对同一字段给出不同值时，Solver 会拒绝启动。服务的 `contextWindow` 同时控制 `model_context_window` 和 `model_auto_compact_token_limit`。需要单独调整压缩阈值时，移除服务的上下文覆盖，在原生文件中明确设置这两项。

用 SDK 捕获 SimpleAgent 资源时，`resolveSolverResources` 将内联 `resources.settings` 写入快照中的 `settings.json`，优先于同名文件。输入目录保持原样。后续评测直接使用解析后的资源树，避免重复传递内联设置。

## 选择运行时来源

大多数 Solver 在省略 `evaluation.solver.config.runtime` 或指定 `runtime: { version: latest }` 时，会在新实验准备阶段查询最新发布版本。npm 包使用配置源的 `latest` 标签，可能指向 RC。TRAE 使用公开稳定版，ZCode 使用最新 GitHub Release 对应源码中的 CLI 版本，Hermes 使用最新 GitHub Release，DeepAgents 和 JiuwenSwarm 选择配置的 Python 索引中未撤回的最新稳定版 wheel。支持 Simple API 的 JSON 和 HTML 两种响应，撤回原因留空的文件也会排除。Dify 使用远端服务。

`inspect` 离线显示 `latest`。`warmup` 和每次新 `run` 分别解析一次，可能选到不同版本。实验在 `manifest.json` 的 `runtimeProvenance` 中记录实际的 `harnessVersion` 或 `piSdkVersion`。Worker、续跑和补测复用原实验的归档，仍受下文的可复现性限制。发布源不可达、原生资源版本范围不匹配或所需补丁不可用时，准备会失败。可通过 `--network` 配置网络，或像下面这样显式固定版本。

TRAE 和 ZCode 的导出配置可能带有自动生成的 `runtime.releaseLock`。它记录与该版本匹配的发布文件校验信息或源码提交。原样保留这个字段，后续准备和回放就能在上游发布新版本后继续定位原来的文件。手写配置只需选择版本，切换版本时重新锁定。对未内置映射的版本，首次锁定需联网读取 TRAE 对应版本的清单，或 ZCode 的发布列表和 CLI 源码。ZCode 匹配最近 100 个发布，较早的版本请保留并使用已导出的锁。

```yaml
benchmark:
  name: terminalbench
evaluation:
  solver:
    name: codex
    config:
      runtime:
        version: "0.166.0"
```

也可以将 `runtime` 替换为 `{ path: ./my-codex }` 或 `{ source: local }`。路径相对实验 YAML。已知布局的源码会重新构建。显式目录可以指向已构建的包，原生 CLI 也可提供兼容的二进制文件。`source: local` 在 Evaluator 进程所在机器上查找已安装的 Harness，再将实际文件用于求解。Docker 的二进制必须与任务平台兼容。从 Windows 或 macOS 提交 Linux Docker 评测时，可提供能够在 Docker 中构建的源码或 Linux 产物。

| Solver / Harness | 来源说明 |
| --- | --- |
| Codex、OpenCode、Qwen Code、ZCode | 支持各自识别的源码布局。Codex 用 Cargo，OpenCode 用 Bun，Qwen Code 用仓库的构建和 bundle 脚本，ZCode 用 pnpm 构建 CLI。 |
| Claude Code、CodeBuddy、Kimi Code、MiniMax Code | 可以指定 npm 精确版本、可识别的安装目录或 npm 包。依赖特定版本补丁的工具开关受校验约束。 |
| TRAE、ZCode | 正式版本必须有 Evaluator 能验证的发布记录。也可以提供带配套资源的产物。 |
| SimpleAgent、Pi | 使用所选运行时的 Pi SDK。 |
| DSH、Hermes、DeepAgents、JiuwenSwarm | `config.resources.path` 指向原生资源，`config.runtime.path` 指向运行时源码。 |
| Dify、其他内置和远程 Solver | 使用对应服务或插件配置。自定义 Solver 通过 [Cordis patch](../development/external-plugins.md) 注册。 |

Local 和 Docker 使用 uv 安装解析出的 `workswarm` 精确版本及其声明的 OpenJiuwen SDK。发布包最低支持 0.2.11。只需设置 `evaluation.solver.name: jiuwenswarm`，可以省略 `config.runtime` 和 `config.resources`。在主机 PATH 提供 uv 或设置 `UV_BIN`，Docker 构建需要 Linux x86_64 版 uv。首次安装需要获取 Python 3.12 和依赖。发布包自带无界面入口，无需额外下载源码或提供 wheel。

| `config.runtime` | JiuwenSwarm 的来源 |
| --- | --- |
| 省略或 `{ version: latest }` | 每次新实验查询最新正式版。并发任务和续跑复用归档的精确版本，查询失败时直接报错 |
| `{ version: "0.2.11" }` | 固定版本，跳过最新版本查询。指定更新版本时会检查发行版本和入口，原生接口仍可能变化 |
| `{ source: local }` | 仅 Local。通过 `JIUWENSWARM_CHECKOUT`、`JIUWENSWARM_BIN` 或 PATH 查找已有环境。二进制变量填写虚拟环境中 `jiuwenswarm-process` 的绝对路径 |
| `{ path: ./jiuwenswarm }` | 使用源码。Local 先在工程内执行 `uv sync`，也可以用 `JIUWENSWARM_BIN` 指定匹配的入口。Docker 源码构建沿用 `JIUWENSWARM_OPENJIUWEN_WHEEL` 和 `JIUWENSWARM_INTELLI_ROUTER_WHEEL` |

多轮实验锁定本机源码时，快照不包含 `.venv`。请将 `JIUWENSWARM_CHECKOUT` 指向已执行 `uv sync` 的原工程，或将 `JIUWENSWARM_BIN` 设为匹配的 `jiuwenswarm-process` 绝对路径。保留该环境供续跑校验启动器和 Python 解释器。迁移回放时在目标机准备对应版本并重新设置 `JIUWENSWARM_BIN`。

新版通过标准输入执行 `--run-json -`，从 JSONL 的终态读取答案。事件允许 `payload: null`。成功终帧的 `output` 为 `null` 时使用已收到的正文，没有正文时返回空字符串。缺少终帧时保留已验证的事件，求解不会被判为成功。日志、记忆数据库和配置保存在尝试的私有目录，工具仍在题目工作区运行。旧版源码保留单个 JSON 输出兼容。

JiuwenSwarm 的 JSONL 每帧最多 64 MiB，换行分隔符不计入帧大小。多帧会话的累计大小可以超过该值。单帧超限或损坏时，求解失败并保留此前已验证的事件。旧版单个 JSON 包仍限制为 64 MiB。详见[会话产物](reference/artifacts.zh-CN.md)。

JiuwenSwarm 在容器启动后交付候选。使用发布包或标准源码安装时，仅修改 Skill 可以复用最终镜像。自定义构建步骤仍可读取完整的构建输入。Docker 中锁定为 0.2.11 的原生进程若在进入 `projects.json` 文件锁前等待超时，最多额外尝试两次，仍受求解时限约束。不会重放已执行的写入。

网关缺少供应商用量时，先比较同一次求解的控制记录、数字检查点与原生汇总。保留有依据的计数及未完整覆盖的标记，不叠加来源或重新发起模型调用。

Local 和 Docker 都按当前求解预算设置 JiuwenSwarm 的 `timeout_seconds`。优先使用 `evaluation.solveTimeoutSeconds`，省略时采用题目给出的求解时限。两者均未设置时使用整题剩余时间。所有情况都受整题剩余时间限制。需要提前停止时，可设置 `evaluation.solver.config.jiuwenswarmTimeoutSeconds`。例如题目允许 8 小时且整题预算充足时，默认不会在第 600 秒停止。显式设置原生上限为 600 秒后，若整题仍有时间，默认会继续验证已有工作区。

运行 `arsi-evaluator inspect experiment.yaml`，查看 `solverRuntime` 的来源、布局、可读版本和目标平台。识别成功后运行 `arsi-evaluator warmup experiment.yaml`，在任务环境中准备并验证实际 CLI。在使用 Docker 的 Ray 或 Ray Jobs 实验中，Evaluator 会分发已解析的版本、依赖锁或宿主来源快照。

### 按安装方式选择输入

- CodeBuddy、Kimi Code、MiniMax Code 和 Qwen Code 的 npm 安装可指定包目录或包声明的命令文件，保留同包资源和依赖锁。独立安装的 Claude Code、OpenCode 和 TRAE 可直接指定二进制文件，配套文件保留在原位置。ZCode 源码工程的 CLI 版本取自 `apps/zcode-cli/package.json`。
- DSH 可指定 pnpm 工作区根目录、已安装的 `@deepseek-ai/dsh` 包或包内的 `lib/bin.js`。Solver 还需使用 DSH SDK。Pi 和 SimpleAgent 可指定 Pi SDK 包、该包公开的入口或已安装的 `pi` 命令文件。普通 CLI 无法替代这些 SDK。
- Hermes 工程需包含 PM 激活脚本和依赖锁，包版本为 `0.0.0` 时还需发行版本标记。DeepAgents 可指定 wheel、Python 工程或含 `libs/deepagents/pyproject.toml` 的仓库根目录。选择仓库根目录时，`build` 在根目录执行，安装时选择嵌套的 Python 包。选择 JiuwenSwarm 源码时，Local 环境需保留已准备好的解释器。

### 选择源码构建方式

定制工程保留原生运行协议时，继续选择原生 Solver。Evaluator 负责构建和运行，ARSI Application 负责优化和交付源码。开发了采用独立协议的新 Agent 时，选择 `name: custom`。

1. 使用已安装的 CLI 或官方二进制时，保留原有安装方式。Evaluator 不会主动取源码替换二进制。通过源码发布的 Harness 沿用上表所述的安装方式。
2. 标准源码工程只需指定 `runtime.path`。Solver 识别工程结构并选择内置构建流程。例如 `runtime: { path: ../codex }` 会选择 `codex-rs` 下的 Cargo 工作区。Pi 和 SimpleAgent 可指向包含 `package-lock.json` 和 `packages/coding-agent/src/index.ts` 的工作区根目录，也可继续使用[已构建的 SDK 包](deployment/runtime-verification.zh-CN.md)。
3. 使用自己的构建命令并保留标准产物路径时，在 `path` 下方并列填写非空的 `runtime.build` 列表。它会替换 Codex、OpenCode、Qwen Code、ZCode、DSH 或 Pi SDK 的默认源码构建步骤。Hermes、DeepAgents 和 JiuwenSwarm 会先执行这些命令，再安装或加载 Python 工程。Solver 继续准备运行环境并检查原生接口。构建命令拥有目标环境的执行权限，可能需要联网，复现性有限。 对标准 Codex 工程，Docker 会先为显式的 `cargo` 命令准备 rustup。请在 `codex-rs` 下运行，并生成 `target/release/codex`。
4. 原生 CLI 的工程结构或产物路径变化时，按下节示例同时指定 `runtime.entry`。SDK 和 Python 适配器要求原生工程结构，不接受 `entry`。构建命令不能与发行版本或 `source: local` 一起使用。

DSH 源码工程默认使用项目 `packageManager` 指定的 pnpm 版本构建。显式指定 `runtime.build` 会替换默认构建步骤。两种方式下，Solver 都会在 Evaluator 运行目录内单独准备锁定版本的 pnpm，供 DSH 原生插件管理器使用。通过路径指定 DSH 程序包时也采用这一机制。即使工程本身可离线构建，准备环境时也要能访问 npm 仓库或配置的镜像。安装插件无需全局安装 pnpm，切换插件不会改变构建配方。

例如，定制的 Qwen Code 工程可自带 `scripts/build-for-ci.mjs`，由它完成依赖安装并生成 `dist/cli.js`。构建后 Solver 仍会检查 CLI 和 ACP 协议。

```yaml
evaluation:
  solver:
    name: qwencode
    config:
      runtime:
        path: ../qwen-code
        build:
          - executable: node
            args: ["scripts/build-for-ci.mjs"]
```

### 构建兼容的自定义 CLI

`version`、`path`、`source` 三选一。原生 CLI 的项目结构与官方仓库不同时，可以在 `runtime` 下与 `path` 同级声明 `entry`，已经构建好的项目可以省略 `build`。下面的项目在 `packageManager` 中固定了 pnpm 版本，入口兼容 Codex 协议。

```yaml
benchmark:
  name: terminalbench
evaluation:
  solver:
    name: codex
    config:
      runtime:
        path: ../my-code-agent
        build:
          - executable: pnpm
            args: ["install", "--frozen-lockfile"]
          - executable: pnpm
            args: ["build"]
        entry:
          executable: node
          args: ["dist/cli.js"]
```

每条构建命令指定程序、参数列表和可选的相对工作目录 `cwd`。JavaScript 或 Python 入口使用 `node`、`python` 或 `python3`，第一个参数填写脚本在工程内的相对路径。原生程序直接填写可执行文件的相对路径。目录和入口应位于快照内。构建使用目标环境中的执行权限，Local 在本机执行，Docker 需要可用的构建工具链。只对可信项目使用此功能。入口仍须通过所选 Solver 的协议检查。

兼容原生协议的独立脚本可直接用 `runtime.path` 指向所选 npm 包以外的 `.js`、`.cjs`、`.mjs` 或 `.py` 文件。此时仅复制该文件。需要同目录依赖时，请指定工程根目录和 `entry`。带 `build` 的非标准 npm 定制工程可通过 `package.json` 的 `bin` 映射推断产物。匹配多个不同入口时需要显式填写 `entry`，显式配置优先。

例如，兼容 Claude Code 无界面协议的 Python 工程可使用以下配置。Docker 使用 Evaluator 固定的 Python 解释器。Local 通过 PATH 查找用户指定的解释器。此示例只分发两个自包含的 Python 文件。

```yaml
evaluation:
  solver:
    name: claudecode
    config:
      runtime:
        path: ./my-claude-cli
        entry: { executable: python3, args: [cli.py] }
        portable:
          files: [cli.py, tools.py]
environment: docker
```

Git 工作区按磁盘内容收集已跟踪文件和未被忽略的新增文件，包括 `src/session` 下的修改。请包含依赖锁、初始化子模块、移除认证文件，并把实验输出放在源码树外。原生 CLI 在 Local 下使用 `source: local` 直接调用本机安装。无法迁移依赖时，Docker 需要显式指定源码或目标平台的产物。

在 `manifest.json` 的 `runtimeProvenance` 中分别比较源码摘要 `runtimeSourceContent` 和依赖摘要 `runtimeDependencyContent`。`runtimeRecipeContent` 标识安装步骤、启动脚本和探针，`runtimeContent` 标识完整安装输入。使用自选入口安装的原生 CLI 还会在 `agent/solver-runtime.json` 记录目标平台和入口文件摘要。该记录优先使用声明版本。若没有声明，准备阶段会尝试从 `--version` 第一行提取唯一的语义版本号。离线检查不会执行用户程序。默认安装路径不保证有该文件。

`runtimeReproducibility: limited` 只支持单机执行，本机[续跑](usage.zh-CN.md#续跑与重建报告)只能复用已完成的结果。除明确声明 portable 产物的受支持 Docker 工程外，自定义 `build`、以解释器启动的自定义 `entry` 和直接使用本机安装都属于这一类。需要使用 Ray、续跑未完成的题目或补测时，请提供可迁移的原生二进制或适配器能识别的带锁发布包。补测应保留原运行的私有目录 `.solver-runtime`，其中可能包含源码。请勿将该目录作为公开报告分享。

`locked` 表示满足当前的分发与恢复准入条件。查看 `runtimeProvenance.runtimeArtifactMode` 判断交付边界。内置源码构建（`built-on-target`）固定输入，各目标环境可独立构建并复用本地缓存。直接准备源码（`source-on-target`）可能依赖目标环境的解释器和库。工具链、系统库及最终文件可能不同。有依赖摘要时另见 `runtimeDependencyContent`。要求每个节点使用相同产物时，请在受支持的 Docker 工程中声明 `runtime.portable`，核对 `portable` 模式、`runtimeArtifactContent` 和目标平台。没有该字段时请按实际安装方式判断。

ZCode 的托管发布版通过发布标签固定源码提交和归档摘要，在目标环境用 pnpm 构建 CLI。CLI 版本取自该提交的清单。GitHub 原始文件服务返回 HTTP 5xx 时，适配器会在原有时限内通过配置的 GitHub API 读取同一提交的同一文件，最多回退一次。可用 `inspect` 查看 `preparation: build`。已有可执行程序及配套资源时可直接指定 `runtime.path`。

Pi、DSH 和 JiuwenSwarm 只在 Local 支持 `source: local`。DeepAgents 和 Hermes 可省略 `runtime` 以选择默认发布版，也可指定 `path` 或精确版本。下面几种依赖会影响续跑。

- Hermes 能固定源码副本或发布版本的提交号，但安装时还会准备插件环境，传递依赖仍为 `limited`。在 Linux 上，Hermes 1.1.1 会在干净的环境中检查自带的 Node.js。请在主机或镜像中安装 `libatomic.so.1`（Debian 和 Ubuntu 的软件包名为 `libatomic1`）。只设置 `LD_LIBRARY_PATH` 无法通过该检查。适配器同时支持原有的进程内调用和经原生 Gateway 执行的单次调用。后一种方式会为当前尝试启动仅处理会话的 Hermes 进程。Evaluator 收集工具事件和本次会话记录后回收自己启动的进程。无需预先部署 Hermes 服务或额外配置凭据。
- JiuwenSwarm 发布包固定顶层版本，传递依赖在安装时解析。发布包、源码和本地环境的可复现性均为 `limited`。
- Local DeepAgents 需要 POSIX 环境，优先使用 `UV_BIN` 或 PATH 中的 `uv`。没有可用的 uv 时，使用 `PYTHON_BIN` 或从 PATH 探测带 venv 和 pip 的 Python 3.11 及以上版本。安装时只传递选中的工具。依赖在准备工作流时解析，可复现性仍为 `limited`。Docker DeepAgents 在提交端使用 `uv pip compile` 为 Linux/amd64 和 Python 3.12 生成带哈希的依赖锁，提交端需安装 uv 并能访问相关 wheel。

Hermes 的 Docker 运行时随附 `libatomic.so.1`，适用于缺少该库的精简任务镜像。自定义 Chat Completions 服务由运行器在 Hermes 启动前配置，主进程和继承配置的委派进程共用本次尝试的本地网关。

## 源码来源与独立交付

[Codex 评测](deployment/codex-home.zh-CN.md)分别指定程序与可选资源。使用 [CustomSolver 或兼容原生 CLI 的 Docker 工程](deployment/custom-artifacts.zh-CN.md)时，显式指定 `runtime.entry` 和 `runtime.portable.files` 后，提交端可以将经校验的产物分发至 Ray 节点。保留归档的已完成实验可通过 SDK 导出实际评测的文件。

支持工程目录的 Solver 可以使用以下来源。请将仓库、版本和子目录换成已审查的项目。

```yaml
runtime:
  repository:
    git: https://github.com/your-org/agent.git
    ref: v1.2.0
    path: packages/agent
    submodules: false
  entry: { executable: node, args: [main.mjs] }
```

选择仓库根目录时省略 `path`。仅支持自定义入口的 Solver 使用 `entry`。提交端需要 Git 和公共 HTTPS 访问。捕获时解析分支或标签并记录实际提交，复现时建议直接固定提交。快照不含 Git 元数据，拒绝链接和未明确授权的子模块。允许递归子模块会连接工程声明的公共仓库，仅接受绝对 HTTPS 地址，最多嵌套八层。请预先审查嵌套依赖。工程仍需满足各 Solver 的版本、构建、依赖锁和运行条件。

### 用显式输入加载指令和角色

资源路径相对于实验 YAML。示例中的角色目录只包含一个 `agent.md`，可选的 YAML 头中 `name` 应与目录同名。每次评测使用独立目录。

```yaml
evaluation:
  solver:
    name: qwencode
    config:
      runtime: { version: '0.28.0' }
      resources:
        instructions: [./QWEN.md]
        plugins: [./extensions/arithmetic]
        subagents: [./agents/inspector]
        mcpServers:
          - { name: proof, transport: http, url: 'http://127.0.0.1:37429/mcp/reinspect' }
```

可用 `solverCapabilities(name)` 查询 `resources`、`instructions` 和 `agentFormat`，用 `resolveSolverResources` 解析显式输入。Codex 和 TRAE 使用 `agent.toml`。Pi 与 SimpleAgent 支持指令文件和扩展。DSH 的子 Agent 深度属于 Cordis 配置。若使用整理好的资源树，可改用 `resources.path`。同一个资源不可重复声明。请在可信的隔离环境中执行代码、插件与 MCP 命令。

程序来源与资源来源独立。这里的 SDK 不发现、修改或回滚已有安装。安装目录的筛选、备份与交付由调用方负责。

## 通过 YAML 运行自研程序

`custom` 使用任务工作目录启动一次进程。路径相对实验 YAML 解析。单文件可执行程序只需 `runtime: { path: ./bin/agent }`，不会打包同级文件。工程目录需要声明入口。以下示例用 Python 读取一道本地 GPQA 题，程序应打印类似 `Answer: B` 的最终答案。

```yaml
benchmark: { name: gpqa, config: { localPath: ./questions.csv } }
evaluation:
  solver:
    name: custom
    config:
      runtime:
        path: ./agent
        entry: { executable: python3, args: [main.py] }
      invocation: { input: stdin, output: stdout }
environment: local
```

使用默认标准输入输出协议时可省略 `invocation`。Node.js 项目可写 `entry: { executable: node, args: [main.mjs] }`。运行 `arsi-evaluator inspect experiment.yaml` 预先检查入口、本机工具和目标平台。由构建生成的入口在构建时检查。Docker 构建使用镜像中的工具，portable 构建需要 Linux amd64 Docker。多轮实验可以用 [SDK 运行时接口](sdk.zh-CN.md#多轮实验锁定同一个-harness) 固定程序。依赖配套文件时使用工程目录，凭据应放在工程外。

- 默认把完整提示和一个换行符写入标准输入，读取最多 4 MiB 的 UTF-8 标准输出。使用 `invocation.args: ["--task", "{task}"]` 可把题目作为单个参数传入，避免 shell 展开。`input: json` 改为发送包含 `id`、`prompt` 和可选 `payload` 的一行 JSON。`output: json` 要求输出对象的 `finalText` 为非空字符串。调试信息写入标准错误。非零退出、空答案、无效 JSON 和超限输出均判为执行失败。
- 自定义程序可用 `output: json` 返回整次求解的用量，例如 `{"finalText":"ok","usage":{"inputTokens":120,"outputTokens":30,"totalTokens":150}}`。程序负责合并主调用和子调用，每次请求只算一次。输入和输出必须是非负安全整数，合计也须在安全整数范围内。`totalTokens` 可省略，填写时须等于两者之和。无效的 `usage` 会导致协议错误。纯文本或省略 `usage` 时用量未知。
- `usage` 可选填 `cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`、`costUsd` 和 `modelUsage`。按模型拆分时，每个模型的值包含输入、输出和总量三项，可带相同的数值明细。每个模型的总量须等于输入加输出，按模型汇总的各项 Token 数不能超过整次求解中对应的已知计数。缺失明细留空，详见[用量统计](reference/results.zh-CN.md)。
- `runtime.entry.executable` 可以是 `python`、`python3`、`node` 或工程内相对路径。脚本入口的第一个参数是工程内脚本路径。编译工程可增加 `runtime.build: [{ executable: cargo, args: [build, --release] }]`，入口设为 `{ executable: target/release/my-agent }`。构建命令按顺序在安装副本中执行，可指定相对 `cwd`。自备工具链和依赖。未指定 `runtime.portable` 时，运行 Python 脚本需要任务镜像提供解释器。[可分发的 Python 工程](deployment/custom-artifacts.zh-CN.md)使用固定版本的专用解释器。仅使用可信程序和构建命令。
- 程序可以从 `ARSI_PROJECT_DIR` 定位工程。可选的 `resources.path` 提供 `skills/<name>/SKILL.md`，程序自行读取 `ARSI_SKILLS_DIR` 下的技能。没有额外技能时不设置该变量。运行记录包括调用起止和最终答案，程序内部的工具事件与 token 用量不会自动推断。
- 无需模型的程序可以省略 `services`。若程序要使用评测服务，请配置 `services` 和 `invocation.modelEnv: true`，仅求解进程获得 `MODEL_NAME`、`MODEL_API_KEY` 和已配置的 `MODEL_ENDPOINT`。密钥用环境引用，禁止在输出或参数中打印。自研程序没有官方版本通道。复杂交互可用[外部 Solver 插件](../development/external-plugins.md)。

## Docker 多轮评测中的候选与状态

同一题目镜像、平台和安装输入下，切换或移除无需构建的 Skill、插件、提示词和配置可复用最终 Solver 镜像。DSH、Hermes、JiuwenSwarm、Pi、SimpleAgent 和 DeepAgents 的内置 Graph 在启动后交付动态文件。其他原生 CLI 和 Custom 从本次快照加载已声明的资源。安装依赖、源码构建、自定义 Graph 的可编辑安装或读取资源的自定义构建变化，仍可能产生新镜像。

候选内容仍属于实验身份。更换候选应开始新实验。续跑与补测核对原候选，已完成的题目复用结果，新求解使用新容器和工作区。可回放的实验从归档输入恢复，无需导出运行中 HOME。每次 Attempt 有私有 HOME、XDG 和临时目录。多步任务切换执行用户时，分别使用各自的私有目录。Custom 可通过 `ARSI_STATE_DIR` 定位状态目录。Local 显式持久目录、自定义程序自行连接的存储和 Dify 服务端状态由使用方管理。

请只提交初始资源。原生资源根目录不接受历史会话、轨迹、日志、运行锁、数据库及登录文件。JiuwenSwarm 还会检查 `templates/` 覆盖的 HOME 和原生 Agent 目录。显式提供的 `initial-memory/MEMORY.md` 或独立的 `initial-memory/memory.db` 会按候选摘要锁定，仅在首次初始化时复制到私有 `agent/workspace/memory/`。同一用户的后续步骤保留已写入的记忆。不要上传 WAL、SHM 或使用中的数据库。实际读取取决于原生记忆配置。Skill 参考数据和插件源码可以包含合法的数据库或日志样例。路径检查无法识别伪装成普通文本的记录和密钥，提交前仍需检查内容。

需要将原生状态放入内存时，参见[配置指南](config.zh-CN.md#docker-原生状态存储)。

## 按能力和资源选择 Solver

在 `evaluation.solver.config.capabilities` 声明能力。省略时沿用默认值。下方工具表给出各字段取值，同一开关不可同时写在顶层和子项中。Codex 可用 `shell: enabled` 或 `shell: disabled`。Claude Code 还支持 `tools: { allow: [Read, Grep], deny: [Bash] }`，工具名称交由原生 CLI 解释。工具开关不能替代文件系统或网络隔离。无法支持的能力和资源类型会报错。

```yaml
evaluation:
  solver:
    name: codex
    config:
      capabilities:
        shell: disabled
        webSearch: disabled
        webFetch: disabled
        subagent: disabled
      resources:
        skills: [./instructions/product, ./instructions/format]
        nativeConfig: ./config.toml
        mcpServers:
          - { name: arithmetic, transport: http, url: "http://127.0.0.1:28964/mcp" }
```

列表项可以指向单个本地目录，技能还可以指向多个技能的父目录。Git 条目如 `{ git: "https://github.com/your-org/project.git", ref: v1.0, path: skills/product }`。建议指定提交号。提交端需要 Git 和 HTTPS 访问能力。解析时记录实际提交并将校验后的内容缓存到 `~/.cache/arsi-evaluator/resources`。原生 CLI 和 CustomSolver 的技能目录支持 `SKILL.md`、`references/`、`scripts/` 和 `assets/`。仅加载可信代码，单文件不超过 8 MiB，组合后总量不超过 32 MiB。排除密钥、链接、依赖目录和私有状态。同名资源报错。列表与原生目录 `resources.path` 二选一，两种方式均可附加 MCP。

显式选择 Git 来源时，`inspect`、`doctor`、`warmup` 和 `run` 在加载 YAML 时会解析提交、获取内容并写入本机缓存。HTTPS Git 与嵌套子模块使用提交端的 `proxy.host` 和 `sources.github.repository`，支持取消。离线检查请使用本地路径。

CLI 和 CustomSolver 的 Skill 可带字符串键值的 `metadata` 与 `agents/openai.yaml`，后者仅允许 `interface` 和 `policy.allow_implicit_invocation`。MCP 依赖需通过资源配置显式声明。禁用 Skill 时，仍可加载该 Solver 允许的独立插件和配置。生效目录下若有显式 Skill，校验会报冲突。

运行前可通过 SDK 的 `solverNames`、`solverCapabilities(name)` 或检查结果中的 `solverRuntime.capabilities` 查询能力。具体版本和协议仍由适配器校验。HTTP 地址必须从求解环境可达，不能包含认证、查询串或片段。stdio 示例为 `{ name: calc, transport: stdio, command: node, args: [server.mjs] }`，执行环境需提前提供程序、脚本和依赖。不要将密钥放入参数。任务 MCP 和 Solver MCP 会合并，发生重名时报错。

能力表描述适配器声明。要确认一次执行中工具实际可见、被调用并返回结果，请检查模型请求、工具事件和返回值。导出配置若含本地缓存路径，仅能在可访问相同快照的环境复用。跨机交付请一并复制生效资源并更新相对路径。

| Solver | 列表字段与原生配置 | MCP 传输方式 |
| --- | --- | --- |
| Codex | plugins、skills、subagents、nativeConfig（TOML） | http、stdio |
| Claude Code | plugins, skills、nativeConfig（JSON） | http、sse、stdio |
| CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、OpenCode、TRAE、ZCode | plugins, skills | http，取决于运行时协议协商 |
| DSH、Hermes | skills、plugins，插件需原生清单 | http |
| Pi | plugins, skills、extensions、nativeConfig（settings.json） | http、sse |
| JiuwenSwarm | plugins, skills、packages、nativeConfig（config/config.yaml） | http |
| DeepAgents | skills, tools, middleware, subagents, path | http，由图接收 |
| Dify | plugins, nativeConfig（workflow.yaml）或已发布应用 | 无 |
| SimpleAgent | plugins, extensions, packages, skills, nativeConfig (settings.json) | http、sse |
| CustomSolver | skills、plugins、nativeConfig（JSON） | http、sse、stdio 声明 |
| choice-logprobs | 无 Agent 工具或资源列表 | 无 |

Codex 原生配置允许设置推理强度与摘要、详细程度、上下文和压缩限制、个性、开发者指令、项目文档字节限制和候选文件名、压缩提示。Claude Code 允许语言、输出风格、思考、强度、加载提示和共同作者设置。模型路由和权限设置由评测器管理。CustomSolver 按需传入 `ARSI_RESOURCES_DIR`、`ARSI_SKILLS_DIR`、`ARSI_PLUGINS_DIR`、`ARSI_NATIVE_CONFIG` 和 JSON 字符串 `ARSI_MCP_SERVERS`。自研程序负责读取和执行资源、连接 MCP 及控制内部工具。

### 原生插件与扩展包

```yaml
evaluation:
  solver:
    name: codex
    config:
      runtime: { version: '0.167.0' }
      resources:
        plugins:
          - ./arithmetic
          - { git: https://github.com/your-org/tools.git, ref: v1.0, path: plugins/review }
```

每一项选择一个可信包，使用与清单名称一致且唯一的目录名。目录名也是优化时的选择键。保留原生清单、代码和附属资源，运行依赖由目标环境提供。不要将已安装依赖和私有状态放入快照。插件代码拥有求解程序的访问能力，应先核查 Hooks、工具和网络行为，并按需隔离运行。加载器会拒绝能识别的技能、子 Agent 和 MCP 声明冲突，无法从任意代码推断其行为。请使用支持相应接口的 CLI 版本。SDK 的 `solverCapabilities(name)` 会返回别名、清单路径、加载方式和运行要求。

| Harness | 加载方式 |
| --- | --- |
| Codex | 通过临时市场将带有 `.codex-plugin/plugin.json` 或根目录 `plugin.json` 的包安装到独立 Codex 主目录 |
| Claude Code、CodeBuddy | 逐个目录传入 `--plugin-dir`，提供 `.claude-plugin/plugin.json` 或 CodeBuddy 原生清单 |
| Qwen Code | 在私有目录安装带 `qwen-extension.json` 的包，`extensions` 是 `plugins` 的别名 |
| Kimi Code | 使用 `kimi.plugin.json` 或 `.kimi-plugin/plugin.json`，写入兼容 2.7 的临时插件索引 |
| MiniMax Code | 使用私有数据目录的本地插件发现机制，启动前核对启用状态，不要求开启第三方市场 |
| OpenCode | 将自包含的 `index.js`、`index.ts`、`index.mjs` 或包目录传入原生插件配置 |
| TRAE、ZCode | TRAE 使用本地安装命令，ZCode 使用临时本地市场 |
| Pi、SimpleAgent | `plugins` 和 `packages` 映射到 `extensions/`。本地包在 package.json 中声明 `pi.extensions` 或 `pi.skills`，也可以同时提供两者 |
| JiuwenSwarm | `plugins`、`agentTemplates`、`agentGroups` 对应 `packages/` 下具有相应 package_type 的原生包 |
| DSH、Hermes、CustomSolver | 使用 DSH 的独立 Profile、Hermes 的原生安装流程，或将目录交给自研程序 |

DSH 和 Hermes 将独立技能安装到私有主目录的 `skills/`。JiuwenSwarm 插件须在 `manifest.json` 中用 `{"skills":[{"dir":"./skills/review"}]}` 声明技能。无界面运行时用技能本名调用。插件与独立技能的目录重名会报错。

独立运行 `jiuwenswarm-process` 时，请检查自己的 `config/config.yaml`。在 JiuwenSwarm 0.2.5b1 中，使用极简 Code 配置时，即使磁盘上已登记技能，模型请求中仍可能缺少 `skill_tool`。请在 `modes.code.rails` 数组中保留已有条目，缺少 `SkillUseRail` 时追加一次。原先没有该数组时可使用以下配置。

```yaml
modes:
  code:
    rails:
      - SkillUseRail
```

安装插件后，检查模型收到的工具列表中是否有 `skill_tool`。例如，若插件的 `skills/review/SKILL.md` 声明了 `name: review`，调用 `skill_tool(skill_name="review")` 应返回该文件的技能正文。Evaluator 在评测期间可以为缺少这项配置的会话补充读取器，独立运行时需要另行确认。

OpenCode 内置版本在准备运行时时安装插件 SDK 和 ripgrep。自选版本和本地构建需自行提供依赖。Codex 使用 Shell 读取技能文件，需要用到技能正文时请保留 Shell 权限。

本机托管和远端 Ray Jobs 都在提交端解析 Solver 资源。`resources.path` 可填绝对路径或相对 YAML 文件的路径，也可以改用 Solver 支持的资源列表。`doctor` 在提交端检查资源目录。运行时，Evaluator 将选中的文件连同可执行标记打包交给 Docker 工作节点。只指定不含凭据的可信资源目录，避免提交无关文件。工作节点无需挂载相同的宿主目录。远端 MCP 服务仍须能从任务环境访问。

手工运行 `pnpm ray:ensure` 时，运维人员可通过 `EVALUATOR_RESOURCES_DIR` 将目录只读挂载到 `/builtin-experiment/resources`，供自行配置的集群使用。本机托管任务忽略此环境变量，按 YAML 分发资源。

`solverCapabilities(name)` 返回静态声明（`scope: declaration`）。请同时检查 `patchRequired`、`patchVersion`、`policyRuntime` 与 `requires`。实际运行还会检查版本、运行环境和网络模式。CustomSolver 将资源位置交给程序，程序负责加载资源。即使已冻结单个可执行文件，解释器和系统库仍可能变化，因此仅标为 `limited`。启用模型环境变量时，Docker 通过标准输入向容器内的辅助进程传递密钥，用户程序从 `MODEL_API_KEY` 读取。

OpenCode 的发行版、用户程序和源码模式都在准备阶段安装锁定的插件 SDK 和 ripgrep。SDK 版本与内置发行版对齐，其他版本需保持插件 API 兼容。由于任务可在执行阶段携带 Skill，即使用本机已有程序，首次准备也需要 npm 缓存或可访问的注册表。离线运行前请预热依赖。

Ray Jobs 分发自包含的 CustomSolver 脚本时，请使用工程目录、`runtime.entry` 和 `runtime.portable.files`。预构建脚本无需 `build`，直接指定单个脚本路径的运行时属于 `limited`。在受控 Ray Jobs 集群的协调容器内运行 `node scripts/ray-smoke/accept-extensions.mjs`，可用插件与技能的随机值核验两个 Docker 工作节点各自的 MCP 回执。若协调容器可使用 BuildKit，加上 `--python-project` 可检查 Python 工程及客户端断线恢复，再加 `--retry-project` 可检查网络下载失败后的补测。

DeepAgents 内置图使用本次尝试的工作目录。Docker 在项目副本中安装依赖，保留原始资源摘要。文件工具和 `execute` 在任务容器中操作同一份文件，验证器可以直接检查生成结果。Local 的文件工具以工作目录为虚拟根目录，内置图不启用宿主 Shell。`tools: none` 关闭工具。自定义图自行选择后端。

DeepAgents 按名称选择资源时使用内置图。内置图会加载 HTTP MCP 工具，并为工具名加上服务名作为前缀。自定义图需要显式处理 `mcp_servers`。每个 `tools`、`middleware` 或 `subagents` 目录提供一个带有无参 `build()` 工厂的 `__init__.py`，返回相应的原生对象。技能通过临时副本挂载在 `/skills/`。自定义图工程可使用 `resources.path`。

内置图将任务提供的 Skill 和显式选择的 Skill 一起挂载。任务可提供单个含 `SKILL.md` 的目录或多个技能的父目录。重名或带符号链接的技能会导致启动失败。`skills: disabled` 会跳过两类技能。服务的 `reasoningEffort` 传给 ChatOpenAI 的 `reasoning_effort`，实际支持的档位取决于模型。

使用内置图时，`subagent: disabled` 会关闭 SDK 的通用子 Agent 和选中的子 Agent。`tools: none` 还会移除文件系统及补充工具，显式 MCP 由 `mcp` 单独控制。自定义图需要在 `build_agent_for_run` 中落实 `policy`、`skills_directories` 和 `reasoning_effort`。运行器会拒绝通过记录中间件发现的越权调用。仅在结果回放中发现的调用会让本次评测失败，已经执行的操作无法撤销。自定义图若绕过中间件并隐藏调用，Evaluator 无法确认该图实际向模型提供了哪些工具。

Dify 插件由服务端工作空间管理。使用 `nativeConfig` 指定工作流 YAML，搭配 `plugins: [./provider]`。每个目录仅含一份 `dependency.json`，其中的 `identifier` 必须与工作流市场依赖完全一致，格式为 `发布方/插件名:版本@64位十六进制摘要`。即使复用发布结果也需要 Console 读取权限。Evaluator 在导入或复用前检查已安装版本，不会安装、升级或卸载共享插件。已发布应用的依赖由服务端管理。

## 控制工具和网页访问

在 `evaluation.solver.config` 中设置以下字段。省略字段或使用 `default` 保留原生行为。显式禁用优先于自动审批。

| 字段 | 可用值 | 实际行为 |
| --- | --- | --- |
| `tools` | `default`、`none` | `none` 关闭 Solver 内置工具，包括 WebSearch、WebFetch 和评测器自动补充的搜索。任务、项目或原生资源自行声明的 MCP 保留。再设 `mcp: disabled` 可同时关闭 MCP。只关闭 Codex Shell 可用 `shellTool: disabled`。 |
| `webSearch`、`webFetch` | `default`、`enabled`、`disabled` | 分别控制搜索和网页抓取。设置 `tools: none` 时两者均关闭。 |
| `subagent`、`mcp`、`skills` | `default`、`disabled` | 分别关闭委派、MCP 连接或技能加载。Codex 和 TRAE 向原生应用服务查询技能路径并逐项禁用。 |

### 各 Solver 支持的开关

所有行都接受六个字段，取值见上表。`支持` 表示该 Harness 可以控制此能力。网页列同时说明工具来自哪里；`原生无` 表示缺省没有对应工具，项目或原生资源扩展可以另外提供。

| Solver | `tools` | `webSearch` | `webFetch` | `subagent` | `mcp` | `skills` |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | 支持 | 原生或补充 MCP | 独立抓取用 MCP | 支持 | 支持 | 支持 |
| TRAE | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Claude Code | 支持 | 原生 / 补充工具 | 支持 | 支持 | 支持 | 支持 |
| CodeBuddy | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Qwen Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Kimi Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| MiniMax Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| ZCode | 支持 | 补充 MCP | 支持 | 支持 | 支持 | 支持 |
| OpenCode | 支持 | 原生 Exa | 支持 | 支持 | 支持 | 支持 |
| SimpleAgent（无原生资源） | 支持 | Pi / 补充工具 | 显式开启时提供直连抓取 | 原生无 | 支持 | 支持 |
| DSH  | 支持 | 原生 / 补充工具 | 支持 | 支持 | 支持 | 支持 |
| Pi  | 支持 | Pi / 补充工具 | 显式开启使用直连抓取 | 原生资源提供 | 支持 | 支持 |
| JiuwenSwarm  | 支持 | 原生或补充 MCP | 沿用原生配置 | 支持 | 支持 | 支持 |
| DeepAgents  | 支持 | 评测器补充工具 | 原生资源或显式开启的补充抓取 | 支持 | 支持 | 支持 |

`tools: none` 可以和 `mcp: disabled` 或任一网页字段的 `disabled` 同用。它与 `webSearch: enabled`、`webFetch: enabled` 分别冲突，因为关闭内置工具也会关闭搜索和抓取。若要使用网页工具，省略 `tools`；若要只保留自行声明的 MCP，省略两个网页字段。

任务网络为 `none` 或 `model-api` 时，默认关闭 WebSearch 和 WebFetch，显式开启任一项会报配置错误。配置域名允许列表后，任务只能抓取列表允许的地址。当前公共搜索后端无法按域名限制搜索范围，因此这类任务默认关闭搜索，显式开启会报错。

local 中的文件和 Shell 操作使用当前操作系统用户的权限，可以写任务目录之外该用户有权写入的路径。Docker 保留指定的用户、挂载和网络策略。CodeBuddy 为主 Agent 和子 Agent 分别设置免审批。

网页工具优先使用 Harness 原生入口。若原生工具需要未配置的厂商凭据，Evaluator 支持补充工具的入口可继续求解，用户继续使用原有模型凭据和网页开关。可识别的原生工具调用失败时，Evaluator 在钩子或下一轮工具结果中补充证据。对于由上游执行、且没有可配对客户端结果的托管工具，Harness 或模型可以选择补充工具。

任务允许公开联网时，使用 Exa 的搜索和抓取分别调用公共 MCP 的 `web_search_exa` 和 `web_fetch_exa`，不使用模型 API Key。补充搜索必须返回结构化来源。抓取失败、回退和后端保存在轨迹或网页工具日志中。Pi 和 SimpleAgent 的补充抓取直连目标网站。配置域名允许列表后，补充抓取也通过 HTTP 直连目标网站，并校验每次重定向。详见[网页工具网络规则](network.zh-CN.md#网页工具网络规则)。

准备 Hermes 或 DeepAgents 时，可用 `--network network.yaml` 指定包源和代理。WSL local 使用宿主可达的代理，Docker 的 `build` 与 `runtime` 分别填写容器可达的地址。将本地模型网关的主机名列入 `noProxy`。详见[网络配置](network.zh-CN.md)。

网页开关控制模型可调用的网页工具。保留 Bash 时，命令能否联网由求解环境决定。MMLU-Pro 可在 Docker 中设置 `benchmark.config.solveNetwork: model-api`，让每个求解容器只访问模型 API。可直接使用 [MMLU-Pro Playbook](../../playbook/mmlu-pro/mmlu-pro-simpleagent.yaml)。

## 生成限额与附件

在 `evaluation.solver.config` 中填写正整数。`maxTokens` 限制一次模型回复的输出 token 数。`maxTurns` 限制主 Agent 在一次求解中的执行轮数，各 Harness 按自己的循环计数。`contextWindow` 设置 Harness 用于自动压缩的上下文容量。Harness 可以提前压缩，为下一次回复和摘要预留空间。

Solver 的 `maxTokens` 和 `contextWindow` 优先于当前服务的同名字段，省略则沿用服务配置。两处都省略时使用当前 Harness 和模型的默认配置。填写不支持的字段会报告 Harness 和字段名。

```yaml
evaluation:
  solver:
    name: claudecode
    config:
      maxTokens: 8192
      maxTurns: 12
      contextWindow: 200000
```

下表记录锁定版本的 Docker 行为验收。通过表示模型端点收到指定输出上限或附件字节、主 Agent 在指定轮数停下，或小窗口实际压缩了历史。原生不支持表示当前 Harness 或原生资源入口拒绝该配置。

| Solver / Harness | `maxTokens` | `maxTurns` | `contextWindow` 自动压缩 | 图片 | PDF 页图 | 原始 PDF |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| TRAE CLI | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| Claude Code | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| CodeBuddy | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| Qwen Code | 通过 | 通过 | 通过 | 通过 | 通过 | 通过（Chat Completions、Messages）；Responses 原生不支持 |
| Kimi Code | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| MiniMax Code | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| ZCode | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 通过 |
| OpenCode | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| SimpleAgent | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| DSH | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| Pi | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| JiuwenSwarm | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| DeepAgents | 原生不支持 | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 |

MiniMax Code 0.7.8 的安装补丁在主 Agent 发起模型请求前检查 `maxTurns`。Docker 中分别设置 1 和 2 轮，200,000 和 36,000 token 窗口都严格执行该上限。小窗口下的自动摘要单独执行，最后一个允许轮次仍可正常给出答案。

Claude Code 的窗口范围是 100,000–1,000,000 token。Codex 和 TRAE 的 `exec` 支持设置上下文窗口和自动压缩阈值。ZCode 使用模型配置中的 `properties.contextWindow` 和 `optionSpecs.maxOutputTokens.max`。JiuwenSwarm 使用 `react.max_iterations`、模型请求的 `max_tokens` 和原生上下文引擎。DeepAgents 的模型、循环和摘要策略由 原生工程中的 Python 工厂决定，当前接口无法为任意图覆盖三项限额。

图片和 PDF 页图要求模型支持 `image`。页图模式会先把 PDF 渲染为图片；原始 PDF 要求模型支持 `pdf`，并接受该 Harness 使用的文件格式。上表的图片能力不包含音频和视频。[附件模式与示例](multimodal.zh-CN.md)

## 选哪一种 Solver

![Harness 只把公开输入交给作答工具，私有测试留到验证时使用](imgs/05-framework-solver-harness.png)

| Solver | 用途 | 额外准备 |
| --- | --- | --- |
| `simpleagent` | 内置 Pi Agent，普通质量题与需要工具/文件操作的任务 | 支持工具调用的模型 API；可选 Pi 原生资源 |
| `dsh`、`pi`、`hermes`、`jiuwenswarm`、`deepagents`、`dify` | 运行对应的 Agent | 用 `config.resources.path` 指定原生资源目录 |
| `codex` | 用 Codex CLI 处理文本、图片和 PDF 页图，执行命令和生成任务文件 | 支持流式 Responses API 和工具调用的模型服务 |
| `claudecode` | 用 Claude Code 处理文本、图片和 PDF，在本机和 Docker 中执行 Bash | 支持流式 Anthropic Messages API 和工具调用的模型服务 |
| `zcode` | 用 ZCode CLI 处理文本、图片和 PDF，在本机和 Docker 中执行 Bash | 支持流式 Chat Completions、Responses 或 Messages 和工具调用的模型服务 |
| `trae` | 用 TRAE CLI 2.0 处理文本、图片和 PDF 页图，执行 shell 命令 | 支持流式 Chat Completions、Responses 或 Messages 和工具调用的模型服务 |
| `codebuddy` | 用 CodeBuddy Code 处理文本、图片和 PDF，执行 shell 命令 | 支持流式 Chat Completions 或 Responses 和工具调用的模型服务 |
| `qwencode`、`kimicode`、`minimaxcode`、`opencode` | 使用对应的正式 Code CLI，处理文本、图片、PDF 页图与工具任务 | 支持流式 Chat Completions、Responses 或 Messages 的模型服务 |
| `choice-logprobs` | 直接请求单个输出位置的候选概率，供 MMLU 评分 | local 环境；模型服务必须实际返回 logprobs/top_logprobs；按需关闭思考 |

Harness 默认用 `simpleagent`。MMLU 预设 `choice-logprobs`，需要模型服务返回候选概率，详见[评分要求](reference/scoring.zh-CN.md#mmlu-概率评分与服务要求)。

即使用 Docker 执行任务，作答插件仍可能在宿主进程中运行，通过执行环境调用工具。作答组件只能读取公开输入。题库或私有验证器负责判分。查看答案和判定时读[结果文件](reference/results.zh-CN.md)。

## 模型服务与独立裁判

对支持的端点，评测器会在求解时启动本地网关，无需另行部署。网关替换本地认证凭据，转发原生请求体和响应流，从响应副本读取用量。它保留客户端的 `stream_options.include_usage` 设置，服务端报错时交由客户端决定是否重试。服务端未返回用量时，[统计结果](reference/results.zh-CN.md)可能不完整。

若 Claude Code 或 Kimi Code 在 Messages 路径返回 401，请核对服务支持的认证头。客户端使用 `x-api-key` 时，网关也通过 `x-api-key` 发送上游凭据。仅接受 `Authorization: Bearer` 的服务可能拒绝这种请求。协议和认证方式均须与客户端匹配。鉴权中止时先查看有效判分数，未返回用量的请求无法确认实际费用。

生成限额、工具限制和搜索补充由独立的评测策略负责。策略生效时可能调整请求或检查工具事件。运行原生基线时，请核对题库的工具限制，并留空可选的覆盖参数。

这是同时声明被测模型和 Judge 的完整两题示例：

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
  judge:
    model: ${JUDGE_NAME}
    base_url: ${JUDGE_ENDPOINT}
    api_key: ${JUDGE_API_KEY}
benchmark:
  name: simpleqa
  config:
    judgeService: judge
environment: local
run:
  maxUnits: 2
output:
  directory: ./results/simpleqa
```

按[快速上手](quick-start.zh-CN.md#3-设置模型变量)的方式设置六个环境变量，然后运行 `doctor` 和 `run`。把 `simpleqa` 换成 `healthbench` 即使用 HealthBench 的 Profile。

- `evaluation.solver.service` 选择求解服务；省略时优先用 `services.default`，否则使用唯一服务。多个非 default 服务必须明确选择。
- **SimpleQA/HealthBench** 用 `benchmark.config.judgeService` 选择裁判，不会自动把被测模型当作裁判。`init` 会为它们生成 judge 服务变量；想显式复用同一个服务，可填 `judgeService: default`。
- **Harbor/WorkBuddy** 的模型验证器使用 `evaluation.verifier.service`。Web 要求裁判，Office 的模型评分可选，详见[Harbor 指南](benchmarks/harbor.zh-CN.md)。这与记录型 Benchmark 的 `judgeService` 不是同一个配置入口。

`api` 缺省为 `openai-completions`。显式 `base_url` 使用 Chat Completions 时，Pi/SimpleAgent 和内置 Judge 在未给当前调用设置 `maxTokens` 时不发送客户端输出上限；填写正整数时才发送。其他 Provider 和外部 Harness 保留各自协议的配置规则。

可在服务条目设置 `maxTokens: 8192` 限制回复。支持重试设置的适配器读取 `services.<名称>.retry.maxAttempts`。符合条件的模型断流还可能触发整题重跑，详见[重试与补测](network-retry.zh-CN.md)。

## SimpleAgent（基于 Pi）

未加载原生资源的 SimpleAgent 提供补充搜索。显式设置 `webFetch: enabled` 后，Evaluator 提供按 URL 直接读取网页的工具，无需 Exa 或 MCP，并遵守任务网络策略。设置 `webSearch: disabled` 可以只开启抓取。单独关闭子 Agent 时，求解进度会说明默认没有委派工具。

`simpleagent` 是 Evaluator 内置的 Solver，使用 Pi SDK 执行 Agent 循环、模型请求与工具调用。不配置原生资源时，使用 Evaluator 默认的指令和工具即可运行；例如 `benchmark: gsm8k` 会选择默认 SimpleAgent，无需额外准备 Pi 原生资源。

Pi 和 SimpleAgent 遵循原生 `defaultTools`。例如 `[read]` 只选读取，`[]` 清空默认工具，`["-bash"]` 从默认集合移除命令工具。扩展工具、MCP 和显式开启的补充能力另行控制。SimpleAgent 停用最后一个 Skill 后可只保留 `resources.settings`。Pi 的 `mcpServers` 与资源目录 `mcp/*.json` 均可声明 HTTP 或 SSE 服务。

### 可选：加载 Pi 原生资源

需要定制指令、技能、扩展或设置时，可以提供 Pi 原生资源。修改为以下片段，保留原 services、environment 等字段：

```yaml
benchmark:
  name: gsm8k
evaluation:
  solver:
    name: simpleagent
    config:
      resources:
        path: ${PI_RESOURCES_PATH}
```

`resources.path` 指向包含 Pi 扩展的目录。`resources.settings` 只覆盖暂存副本的设置。

每次求解在独立 Pi 进程内运行。加载扩展前，Evaluator 会把本次六项开关写入 `PI_SOLVER_TOOL_POLICY`。在激活函数内读取策略，再注册工具、连接 MCP、加载技能或创建子 Agent。子 Agent 应继承同一策略。

### 工具命令超时

工具命令另有超时，增加任务总预算不会自动让单条 shell 命令无限执行。需要调整时：

```yaml
benchmark:
  name: gsm8k
evaluation:
  solver:
    config:
      toolPolicy:
        shellTimeoutSeconds: 180
        shellMaxTimeoutSeconds: 600
```

两项都要填写，最大值不能小于默认值；该片段保留默认的 `simpleagent`。工具调用时实际超时不超过最大值。

## 使用 Codex

服务的 `reasoningEffort` 映射到 Codex 原生的 `model_reasoning_effort`。

每次运行使用新的 `CODEX_HOME`。使用原生认证或关闭 MCP 时，Codex 仍读取本次安装的插件配置。本地执行要求所选 CLI 支持 `app-server` 的 `skills/list`。启动器保留内置技能、本次安装的插件技能、显式选择的技能、任务技能和工作目录内的项目技能，按路径排除额外发现的个人技能。排除仅写入临时配置，复查失败时停止执行。设置 `skills: disabled` 会排除全部发现的技能。执行输出目录中的 `solver-skills.json` 仅保存各类数量和排除数量，不能作为模型调用技能的证明。

若 Codex 报告的无效 Skill 可确认位于工作区和本次 Home 之外的个人或上级技能目录，启动器仅在 `invalidExternal` 中记录数量。工作区、本次 Home 内的错误，以及路径不明、无法验证或复查失败的情况仍会终止执行。

要在本地复查这些行为，可把 `EVALUATOR_CODEX_TEST_CLI` 指向原生 Codex 可执行文件，或把 `EVALUATOR_DEEPAGENTS_TEST_PYTHON` 指向已安装 DeepAgents 和 langchain-openai 的 Python，然后运行 `npx --no-install vitest run tests/integration/native-solver-boundaries.test.ts`。对应的测试使用本地回环服务和合成凭据，检查实际发出的模型请求。没有设置变量时会跳过相应的真实运行时测试。

Codex 保留 `exec` 入口。评测器通过进程内的本地 MCP 提供独立的 `web_fetch`，可在关闭搜索时读取网页正文。关闭抓取会同时撤下 Codex 自带的搜索和打开网页组合工具，此时由补充工具提供搜索并返回来源 URL。同时设置 `webSearch: enabled`、`webFetch: enabled` 和 `mcp: disabled` 时，只开放原生组合工具。模型服务决定该工具是否能打开网页正文。关闭 MCP 后，显式开启抓取也必须显式开启搜索。显式开启搜索且关闭抓取同样会在启动前报错。`tools: none` 同时移除补充搜索和抓取，自行声明的 MCP 仍按 `mcp` 开关执行。

`codex` 在本机或 Docker 的任务目录运行 Codex CLI。Evaluator 在首次准备时安装所选版本，认证来自所选模型服务。将以下配置保存为实验 YAML，设置 `CODEX_MODEL`、`CODEX_ENDPOINT` 和 `CODEX_API_KEY` 后运行。

```yaml
services:
  codex:
    model: ${CODEX_MODEL}
    base_url: ${CODEX_ENDPOINT}
    api: openai-responses
    api_key: ${CODEX_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
output:
  directory: ./results/codex
evaluation:
  solver:
    name: codex
    service: codex
```

- `base_url` 填 API 基址，例如 `https://api.openai.com/v1`，Codex 在该地址下请求 `/responses`。可用 `contextWindow` 指定自动压缩阈值。此 Solver 不支持服务字段 `maxTokens` 和 `retry`。
- Codex 在本机和 Docker 都使用 `danger-full-access` 和 `approval_policy="never"`。
- 使用图片或 `pages` 模式的 PDF 时，在模型服务中设置 `inputModalities: [text, image]`。Codex 会把两种附件都作为图片发送。每次 attempt 的 `agent/` 保存 Codex 事件、Evaluator 轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 Claude Code

服务中显式设置的 `reasoningEffort` 通过原生 `--effort` 设置主 Agent 的档位。CLI 根据模型支持的档位解析该选项，并按原生规则为子 Agent 和工具辅助请求选择档位。

当任务网络允许抓取时，Claude Code 默认向主 Agent 和子 Agent 开放原生 WebFetch，并设置 `skipWebFetchPreflight` 跳过 Anthropic 的域名安全名单查询。任务使用 `none`、`model-api` 网络，或配置 `webFetch: disabled`、`tools: none` 时，会移除 WebFetch。

Evaluator 在本机和 Docker 中安装所选版本的 Claude Code。保存以下实验配置，设置 `CLAUDE_MODEL`、`CLAUDE_ENDPOINT` 和 `CLAUDE_API_KEY` 后运行。

```yaml
services:
  claude:
    model: ${CLAUDE_MODEL}
    base_url: ${CLAUDE_ENDPOINT}
    api: anthropic-messages
    api_key: ${CLAUDE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
output:
  directory: ./results/claudecode
evaluation:
  solver:
    name: claudecode
    service: claude
```

- `base_url` 填 API 基址。Claude Code 会在该地址下请求 `/v1/messages`，通过 `x-api-key` 传递认证。Anthropic 原生服务可填 `https://api.anthropic.com`，DeepSeek 兼容服务可填 `https://api.deepseek.com/anthropic`。
- Claude 启动时关闭自带沙箱。Docker 任务使用 `bypassPermissions`，并沿用容器配置的用户、挂载和网络。在本机以 Linux root 运行时使用 `dontAsk`。本机运行时，Read、Write、Edit 等原生文件工具只能访问任务工作区内的文件，符号链接也按解析后的路径检查。两种模式都遵守显式禁用的工具配置。Bash 按宿主机或容器进程的权限执行。Windows 需要安装 Git for Windows。如果 Claude Code 找不到 Git Bash，将 `CLAUDE_CODE_GIT_BASH_PATH` 设置为对应的 `bash.exe` 路径。
- Linux 运行时通过仅供当前 attempt 使用的本地转发器访问模型，Bash 启动时会清除转发凭据。
- 图片和 PDF 页图需要在模型服务的 `inputModalities` 声明 `image`。原生 PDF 需要声明 `pdf`，并使用接收 `document` 内容块的 Messages 服务。见[图片与 PDF 评测](multimodal.zh-CN.md)。
- `maxTokens` 同时设置 Claude Code 的输出预算和 Messages API 的 `max_tokens`。`contextWindow` 按服务支持的容量填写 100,000 到 1,000,000 token。设为 1,000,000 时，Evaluator 选择 Claude Code 的 `[1m]` 模式，CLI 在发出请求前会从模型名中去掉该后缀。此 Solver 不接受 `retry`。事件、轨迹和 stderr 保存在每次 attempt 的 `agent/` 目录。

## 使用 ZCode

如果 LiteLLM 在 Chat Completions 路由上拒绝 ZCode 发送的 `thinking` 参数，先确认所选模型和代理是否支持 Responses API。支持时可在对应的 `services` 条目中指定 `api: openai-responses`，`base_url` 保留 `/v1`。Evaluator 不会替用户删除原生请求中的参数。

ZCode 的自定义模型路由通过补充 MCP 提供搜索。`webSearch: enabled` 与 `mcp: disabled` 不能同时设置。关闭 MCP 时仍可独立使用原生 `WebFetch`。

在运行时准备阶段，Evaluator 根据解析出的 Git 提交构建 ZCode CLI。首次运行或预热需要访问 GitHub 和 npm registry，后续运行复用构建缓存。预热无需模型密钥。镜像源配置见[网络配置指南](network.zh-CN.md)。

```yaml
services:
  zcode:
    model: ${ZCODE_MODEL}
    base_url: ${ZCODE_ENDPOINT}
    api: openai-completions
    api_key: ${ZCODE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 1800
    roundTimeoutSeconds: 1800
output:
  directory: ./results/zcode
evaluation:
  solver:
    name: zcode
    service: zcode
```

示例给首次构建预留 30 分钟，可按网络情况调整。

`base_url` 使用接口基地址。Chat Completions 或 Responses 通常填写以 `/v1` 结尾的地址。还可设置 `api: openai-responses` 或 `api: anthropic-messages`。此 Solver 不接受服务字段 `retry`。

服务的 `reasoningEffort` 写入 ZCode 原生模型选择中的 `reasoningLevel`。ZCode 根据模型能力解析该档位，并按原生规则为 WebFetch、WebSearch 和后台辅助请求选择档位。

本机和 Docker 都开放 Bash。本机 Bash 具有宿主进程权限，只用于可信任务。Windows 下使用 Bash 工具需要安装 Git Bash。任务需要容器隔离时使用 Docker。

图片和 PDF 页图需要在模型服务的 `inputModalities` 声明 `image`。原生 PDF 需要声明 `pdf`，并使用接收 PDF 的模型服务。每次 attempt 在 `agent/` 下保存脱敏的会话事件、轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 TRAE CLI

当前 TRAE 版本通过原生 `model_reasoning_effort` 为 Chat Completions 设置档位。如需显式设置服务的 `reasoningEffort`，请使用 `api: openai-completions`。Responses 和 Messages 可省略该字段。

TRAE 的原生 WebFetch 可独立于 MCP 使用。原生搜索需要可用的认证；`mcp: disabled` 会移除评测器补充的搜索服务。

Evaluator 在 x64 Windows、WSL 和 Linux Docker 中下载并缓存所选版本的官方 `traecli`。安装前按正式发布清单校验平台、文件大小和 SHA-256。兼容旧版单文件和新版 Linux `.tar.gz`、Windows `.zip` 包。解包需要 Linux 的 `tar` 或 Windows 系统自带的 `tar.exe`，运行时保留主程序和配套工具。首次运行或预热需要访问 TRAE 发布 CDN，预热无需模型密钥。下载代理使用现有的[网络配置](network.zh-CN.md)。

设置 `TRAE_MODEL`、`TRAE_ENDPOINT` 和 `TRAE_API_KEY` 后运行以下实验。

```yaml
services:
  trae:
    model: ${TRAE_MODEL}
    base_url: ${TRAE_ENDPOINT}
    api: openai-responses
    api_key: ${TRAE_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/trae
evaluation:
  solver:
    name: trae
    service: trae
```

- TRAE 按所选模型服务的 `api` 请求接口。在 `base_url` 后，`openai-completions` 拼接 `/chat/completions`，`openai-responses` 拼接 `/responses`，`anthropic-messages` 拼接 `/messages`。`base_url` 需要包含服务要求的 API 前缀，例如连接 LiteLLM 时包含 `/v1`。服务字段 `maxTokens` 和 `retry` 须省略。
- WSL 使用 Bash，Windows 原生使用 PowerShell。两者都使用 `danger-full-access`，审批设置为 `never`。
- 使用图片或 PDF `pages` 附件时，在服务中设置 `inputModalities: [text, image]`。PDF 使用页图模式。每次 attempt 在 `agent/` 下保存脱敏的会话事件、Evaluator 轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 CodeBuddy Code

服务中显式设置的 `reasoningEffort` 通过原生 `--effort` 设置主 Agent 的档位。CLI 根据模型支持的档位解析该选项，并按原生规则为子 Agent 和工具辅助请求选择档位。

2.183.0 使用锁定版本补丁，使 `skills: disabled` 同时关闭项目和插件技能。同一插件的 MCP 仍可在 `mcp` 缺省时运行。

Evaluator 在 x64 Windows、WSL 和 Linux Docker 中安装并缓存所选版本的 `@tencent-ai/codebuddy-code`。首次预热或运行使用配置的 npm registry，预热无需模型密钥。设置 `CODEBUDDY_MODEL`、`CODEBUDDY_ENDPOINT` 和 `CODEBUDDY_API_KEY` 后运行以下实验。

```yaml
services:
  codebuddy:
    model: ${CODEBUDDY_MODEL}
    base_url: ${CODEBUDDY_ENDPOINT}
    api: openai-completions
    api_key: ${CODEBUDDY_API_KEY}
    contextWindow: 200000 # 按所选模型服务的上下文容量填写。
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/codebuddy
evaluation:
  solver:
    name: codebuddy
    service: codebuddy
    config:
      maxTurns: 2000
```

- `base_url` 填 API 基址，例如 `https://api.openai.com/v1`。也可选 `api: openai-responses`。`services.<名称>.contextWindow` 写入原生 `maxInputTokens`，CodeBuddy 用它计算自动压缩阈值。`maxTokens` 指定模型输出上限。省略 `retry`。
- `evaluation.solver.config.maxTurns` 接受正整数，映射到 CodeBuddy 原生 `--max-turns`，限制每次求解的 Agent 执行轮数。省略时不传该参数，保留 CLI 默认值。轮数限制与 `evaluation.solveTimeoutSeconds` 分别生效，先达到的限制会结束求解。
- Windows 原生开放 PowerShell，WSL 和 Docker 开放 Bash。本机命令按宿主进程权限运行，只用于可信任务。Docker 命令在任务容器内执行。
- 工作区的 `.codebuddy/models.json` 会覆盖实验指定的模型端点，发现该文件时 Solver 会在启动 CLI 前报错。使用图片或 PDF `pages` 附件时，设置 `inputModalities: [text, image]`。原始 PDF 需声明 `pdf`，CodeBuddy 将其作为文件发送。每次 attempt 在 `agent/` 下保存脱敏的会话事件、轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 Qwen Code、Kimi Code CLI、MiniMax Code 和 OpenCode

CodeBuddy 2.183.0、Kimi 2.7.0 和 MiniMax 0.7.8 在安装时校验并应用 Evaluator 的版本补丁。CodeBuddy 可以关闭项目和插件技能。Kimi 可关闭技能和项目 MCP，MiniMax 可关闭项目 MCP，并能在派发主请求前执行轮次上限。Solver 来源记录中的 `capabilityPatchSha256` 标识实际补丁，安装目录的 `capability-patch-receipt.json` 保存每个文件修改前后的 SHA-256。

Evaluator 默认在隔离的运行时中安装以下 CLI 的最新版本。Kimi Code 使用 TypeScript CLI，仅在显式启用原生认证时复用登录态。

| Solver 名 | 安装包 | 已验证的参考版本 | 轮次配置对应操作 |
| --- | --- | --- | --- |
| `qwencode` | `@qwen-code/qwen-code` | `0.28.0` | `--max-session-turns`、`model.maxSessionTurns`，并限制本次尝试发出的模型请求数，避免 ACP 忽略启动参数 |
| `kimicode` | `@moonshot-ai/kimi-code` | `2.7.0` | `loop_control.max_steps_per_turn` |
| `minimaxcode` | `@minimax-ai/code` | `0.7.8` | `exec --max-steps` |
| `opencode` | `opencode-ai` | `1.19.6` | `agent.build.steps`，另加模型请求数限制；原生 `steps` 只是要求模型收尾的提示，不能阻止模型继续调用工具 |

在现有实验中选择 Solver，其他 Benchmark 参数照常保留：

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
    api: openai-completions
    reasoningEffort: low
    maxTokens: 65536
    # 只有所选模型支持图片时才声明 image。
    inputModalities: [ text, image ]
benchmark:
  name: mmlu_pro
  config:
    solveNetwork: model-api
environment: docker
evaluation:
  solveTimeoutSeconds: 600
  solver:
    name: qwencode # 或 kimicode、minimaxcode、opencode
    config:
      tools: none
      mcp: disabled
      webSearch: disabled
      webFetch: disabled
      maxTurns: 2000
```

`maxTokens` 控制单次回复的输出，`maxTurns` 设置原生步数，`evaluation.solveTimeoutSeconds` 设置解题时限。Qwen、Kimi、MiniMax 和 OpenCode 的 1 轮与 2 轮对照分别产生 1 次和 2 次主 Agent 请求。省略 Solver 限额时沿用服务配置和 CLI 默认值。MiniMax 自定义模型默认单次输出上限为 16,384 token。Kimi 的原生 Chat 配置不发送输出上限，Evaluator 在模型转发入口补上显式 `maxTokens`。Kimi 和 MiniMax 的未知自定义模型默认使用 200,000 token 上下文，可通过 `contextWindow` 指定服务实际容量。

使用直连或网关时，四者均按所选服务的 `api` 选择协议；显式设置服务 `reasoningEffort` 时，Qwen Code、Kimi Code 和 OpenCode 通过各自的原生会话设置选择档位，MiniMax Code 使用原生 `--effort`。请求格式以及辅助请求是否继承档位均由 CLI 决定。Qwen Code 原生可选的最低档位是 `low`。模型 key 只留在转发进程，子 CLI 使用临时本地令牌。Qwen、Kimi、OpenCode 使用原生 ACP 输入图片，MiniMax 使用原生 `exec --file`。OpenCode 三种协议均可传原始 PDF。Qwen 的 Chat Completions 和 Messages 可传原始 PDF，Responses 使用页图。Kimi 的 ACP 会丢弃二进制资源，MiniMax 的 `--file` 对 PDF 只发送路径说明，这两者使用页图。默认将任务提供的技能目录和 MCP 服务传给所选 CLI。

关闭内置工具时，CLI 模型请求只保留已注册的 MCP 工具声明。评测器也停止自动添加补充搜索，但任务自己声明的搜索 MCP 仍由 `mcp` 控制。任务的网络策略继续生效。

OpenCode 的原生 `websearch` 直接使用 Exa，关闭 MCP 后仍有原生搜索入口。Qwen、Kimi、MiniMax 一旦关闭 MCP，就没有评测器补充的搜索服务；原生搜索能否返回来源取决于当前模型路由和认证。开关允许注册工具，搜索来源以 attempt 中的工具结果为准。

MiniMax 安装时会验证 SQLite 原生模块；如果预编译模块下载失败，原生安装器可能需要 Python、make 和 C++ 编译器。Qwen、Kimi 和 MiniMax 使用 Node.js 24；OpenCode 安装当前平台的正式二进制。下载源、Docker 源和代理使用[网络配置](network.zh-CN.md)，优先用 `--network` 指定可用来源。npm 镜像源尚未同步 MiniMax `0.7.8` 时，将网络 YAML 的 `sources.npm.registry` 改为 `https://registry.npmjs.org`。每次先运行 `warmup`，成功后再 `run`；[MMLU-Pro Playbook](../../playbook/mmlu-pro/) 提供四套示例。

运行产物保存原生 JSONL/ACP 事件、最终答案和用量。ACP 的 `usage_update` 通常表示上下文占用，不能当作累计 Token；优先采用原生最终用量，缺失时采用完整模型响应上报的用量，未上报的值保留为空。

## 原生 Harness 资源

用 `evaluation.solver.name` 选择 Harness。DSH 和 Hermes 使用 `skills/` 或 `plugins/`，Pi 使用 `extensions/`，JiuwenSwarm 使用 `config/`，DeepAgents 使用 `langgraph.json`，Dify 使用 `workflow.yaml`。

| Harness | 配置时需要注意的条件 |
| --- | --- |
| DSH | 六项开关针对锁定版 0.2.2-rc.1。显式开启搜索或抓取时，所选 profile 和模型服务须注册对应的 `web_search` 或 `web_fetch`。搜索插件可回退到补充搜索。 |
| Pi | 显式开启抓取时，优先使用 Evaluator 直连的 `web_fetch`，关闭 MCP 也可使用。由 `pi.webFetchTools` 声明的仅抓取工具和常见抓取工具名在此模式下由 Evaluator 的工具取代。省略 `webFetch` 时沿用原生资源的工具集。同一工具归入搜索和抓取时，两项开关不能相反。`simpleagent.resources` 的别名遵循相同规则。 |
| JiuwenSwarm | 抓取缺省沿用原生资源设置，显式启用可装入原生抓取工具。`mcp: disabled` 会关闭补充搜索；同时显式开启搜索时，主会话必须实际暴露原生搜索工具。配置文件中写有工具名本身不足以证明它可用。 |
| DeepAgents | 内置工具、抓取、委派、MCP 和技能由 `build_agent_for_run` 构建的图控制。仓库维护的示例提供抓取。显式开启抓取时，评测器也会向图提供补充抓取工具。关闭 MCP 后仍可使用评测器注入的搜索和抓取工具。 |

JiuwenSwarm 关闭内层沙箱和审批。主 Agent 和三个默认子 Agent（`statusline-setup`、`explore_agent`、`plan_agent`）各自通过原生 `skill_tool` 读取任务或原生资源提供的技能。启用的 `code_agent` 和 `browser_agent` 也使用各自的读取器。`skills: disabled` 会关闭这些会话的技能发现和读取器，普通文件工具仍按各自的权限执行。网页抓取缺省沿用原生资源的工具配置。`webFetch: enabled` 启用原生 `fetch_webpage`，`webFetch: disabled` 会从模型的工具列表移除它，其他工具仍可用。Hermes 使用本地终端并关闭交互审批。DeepAgents 的工具执行由原生图配置，Dify 由部署的工作流执行。对于能够自行加载工具的图或远端工作流，适配器会拒绝无法落实的限制。

### 在 Ray 上核实 Skill 调用

[Pi 基线](../../playbook/gsm8k/gsm8k-pi-ray.yaml)使用原生配置运行两道 GSM8K 题。[Pi + Skill](../../playbook/gsm8k/gsm8k-pi-with-skill-ray.yaml)只增加一个[检查单位的技能](../../playbook/resources/arithmetic/skills/check-units/SKILL.md)。设置 `MODEL_NAME`、`MODEL_ENDPOINT` 和 `MODEL_API_KEY`，按[操作指南](usage.zh-CN.md)准备 Ray 和 Docker，从仓库根目录执行 `arsi-evaluator run playbook/gsm8k/gsm8k-pi-with-skill-ray.yaml`。资源路径相对于 YAML 所在目录解析。

省略 `resources` 可以验证默认运行方式。显式选择文件或目录可以验证修改后的资源。ARSI 导出的 YAML 使用同一套 Solver 配置，可以直接交给 Evaluator 复跑。先核对工作节点接收的文件摘要，再到轨迹中查找读取 `check-units/SKILL.md` 的 `read` 调用与返回的正文。模型也有可能没有打开 Skill 就答对题目。

### 选择运行方式

先选 `evaluation.solver.name`，再按需配置 `runtime` 和 `resources`。省略 `resources` 时，DSH 使用原生 profile，Hermes 不安装额外插件，Pi 使用默认设置，JiuwenSwarm 使用原生配置，DeepAgents 通过内置的 `create_deep_agent` 工厂运行。该工厂使用 OpenAI 兼容接口。对源码做定制时，`runtime.path` 指向对应 Harness 支持的项目或包，`resources.path` 可以独立指定。

| Solver | `resources.path` 下的原生文件 |
| --- | --- |
| Codex、Claude Code、Qwen Code、Kimi Code、MiniMax Code、OpenCode、ZCode、TRAE、CodeBuddy | `skills/<name>/SKILL.md`，每次运行隔离，重名时报错 |
| DSH、Hermes | 独立技能放在 `skills/<name>/`，插件放在 `plugins/<name>/`，分别使用 DSH 的 `package.json` 和 Hermes 的 `plugin.yaml` |
| Pi | `skills/`、`extensions/`、`settings.json`、`AGENTS.md`，可只提供技能 |
| JiuwenSwarm | `skills/`、`config/`、`templates/`、`packages/`、`agent/`、`plugins/` 和可选的 `initial-memory/`。在私有目录中初始化候选时更新技能登记和插件目录 |
| DeepAgents | `langgraph.json`、`pyproject.toml` 和定义 `build_agent_for_run` 的 Python 文件 |
| Dify | `workflow.yaml`。若已有发布的应用，省略资源目录，设置 `config.dify.baseUrl`、`config.dify.appId` 和执行节点环境变量 `DIFY_APP_API_KEY`。该模式仅调用文本工作流，不导入、发布或更改应用 |

以下示例为 DSH 添加插件。

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-dsh
evaluation:
  solver:
    name: dsh
    config:
      resources:
        path: ${DSH_RESOURCES}
```

`DSH_RESOURCES` 指向包含 `plugins/` 的目录。资源变化后请新建运行。

| Harness 声明 | 对应使用方式 |
| --- | --- |
| `dsh` | 按 DSH 协议准备与运行，工具输出格式见[DSH 说明](usage.zh-CN.md#dsh-工具输出) |
| `deepagents` **Beta** | 在 `langgraph.json` 的 `graphs.agent` 声明 `./agent.py:build_agent_for_run`。Evaluator 将本次策略、任务 MCP、技能目录和中间件传入构图函数，由原生工程在创建主图和子图前应用。旧的 `:agent` 声明在准备阶段报错。 |
| `hermes` **Beta** | 使用 Hermes 适配器 |
| `jiuwenswarm` **Beta** | 使用 Jiuwenswarm 适配器 |
| `pi` **Beta** | 使用 pi，检查发布产物与设置摘要 |
| `dify` **Beta** | 通过 SDK 安装远程应用，再运行 Workflow，见下文 |

某些 Harness 需要本机预装运行时，或在 Docker 准备阶段安装依赖；本机目录不会自动变成容器/远端可用路径。先确认原生资源和 Harness 的部署条件，再按 [Playbook](../../playbook/README.md) 选对应环境。

已有安装位置可用 `dshhome`、`dshprofile`、`hermeshome`、`jiuwenswarmhome` 等 Solver 配置指定；`jiuwenswarmTimeoutSeconds` 只针对对应 Harness。pi 的额外设置放在 `evaluation.solver.config.pi.settings`，其他 Harness 不接受这个字段。

本机 Pi、DSH、Hermes 和 JiuwenSwarm 为每次尝试创建独立可写目录，结束时清理，安装缓存仍可复用。显式指定 `dshhome`、`hermeshome` 或 `jiuwenswarmhome` 会保留目录。持久 Home 中已有的技能、插件、配置和历史可能影响后续评测。仅在需要跨任务状态时使用专用目录。

本机 DSH 只做文本题时可以不安装图片 SDK。图片题要求使用已验证的 CLI 版本 0.2.2-rc.1，且从该入口能加载同版本的 `@deepseek-ai/dsh-sdk-client` 和 `@deepseek-ai/dsh-llm/assistant-stream`。`inspect` 静态检查这两个模块，提示缺包或版本不匹配。Evaluator 不改写本机安装。显式指定 `runtime.source: local` 时，分别记录 CLI 和实际依赖的摘要，依赖摘要包含选用的图片 SDK。该模式仍只适合单次本机实验。

DSH 默认从 npm 解析 `latest`。如插件声明 `peerDependencies["@deepseek-ai/dsh"]`，版本必须满足该约束。Local 可指定 `runtime: { source: local }`。

运行时版本和资源摘要分别记录。

使用 DSH 时，`services.<名称>.contextWindow` 设置当前模型用于压缩计算的上下文容量。使用原生 DeepSeek API Key 路由时，显式填写会为所选模型配置本地目录条目。上下文容量需要给单次回复上限和 Profile 的压缩预留量留出空间，默认预留 65,536 Token。DSH 的普通任务循环没有原生 `maxTurns` 配置，可以用 `evaluation.solveTimeoutSeconds` 设置解题时限。

## Docker 环境准备与网络

Solver 决定 Agent 怎样执行；任务环境决定使用现成镜像还是构建 Dockerfile。选择 `simpleagent` 或 `dsh` 不会直接决定镜像下载方式。`warmup` 不调用模型，但会准备任务镜像、Evaluator 共享的 Node 运行环境，以及所选 Harness 需要的安装依赖；可用缓存会被复用。

同一次预热可能既有 Dockerfile 的 `FROM` 拉取，也有 Evaluator 主动获取 Node 等现成镜像。前者使用 Docker daemon/BuildKit 的网络；后者才使用网络文件中的 `docker.mirrors` 和 `docker.pull`。即使 `docker.pull.method: docker`，Evaluator 仍会先替换镜像地址，再交给 Docker 下载。镜像获取、构建中安装依赖和运行时安装使用的配置边界见[预热期间的镜像与依赖下载](deployment/network.zh-CN.md#预热期间的镜像与依赖下载)。

## 使用 Dify

Dify 使用包含 `workflow.yaml` 的资源目录。

```yaml
services:
  default:
    model: dify-internal-binding
    base_url: http://127.0.0.1:9/v1
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
environment: local
run:
  maxUnits: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-dify
evaluation:
  solver:
    name: dify
    config:
      resources:
        path: ${DIFY_RESOURCES}
      dify:
        baseUrl: ${DIFY_BASE_URL}
        registryPath: ${DIFY_REGISTRY_PATH} # 可选
```

`resources.path` 指向 Dify 工作流；`dify.baseUrl` 填服务地址，例如 `https://dify.example`，不要带 `/v1`、`/workflows/run`、认证信息、查询参数或片段。安装与执行都使用这个地址，不受 SDK 环境变量 `DIFY_BASE` 覆盖。Workflow 接收名为 `task` 的文本输入，返回文本字段 `report` 或 `answer`；其他输出对象保存为 JSON 文本。

在执行安装的节点设置 `DIFY_ADMIN_API_KEY`，或者同时设置 `DIFY_EMAIL` 和 `DIFY_PASSWORD`。安装器从环境变量读取 Console 凭证，缺少凭证时直接报错。导入和发布成功后，安装器为应用创建 Service API key。Ray 节点需分别配置安装凭证。

调用已发布的应用时，`DIFY_APP_API_KEY` 决定请求路由。`dify.appId` 作为 `declaredAppId` 保存，身份状态为 `unverified`。导入模式的 `appId` 来自安装回执。服务事件中的 `workflowId` 仅标识工作流。远端可能重新发布，两种模式的 `workflowRevision` 均标为 `unverified`，复现级别均为 `limited`。

services 保留框架要求的服务元数据，上例中的 `MODEL_API_KEY` 仅用于满足服务绑定要求，不会发往占位地址；实际模型由 Dify 应用内部绑定。`services.<名称>.maxTokens` 和 Solver 的 `maxTokens` 不会修改 Dify 工作流里的模型参数。

`dify.registryPath` 是安装记录文件，相对路径按 YAML 所在目录解析。省略时放在 SDK 默认记录目录下的 `dify/<服务地址摘要>/installations.json`。同一台机器上共享记录文件的并发 attempt 使用文件锁，只创建一个应用；远端节点使用各自的记录文件，不保证跨节点只安装一次。显式记录文件包含其他服务的同一工作流时会报错，需换用另一文件。记录文件含 Service API key，不要提交；评测结果中的 `installation.json` 只保存不含密钥的安装证据。应用按 persistent 模式保留，评测结束不删除远程应用。

导入模式记录工作流摘要和运行器版本。远端 Dify 的版本和已发布工作流的外部修改无法在本地确认。

**Dify Harness 当前不把工作流生成的文件同步回任务环境。** Office、代码仓库修改等文件交付任务应使用能写入 EnvironmentSession 的 SimpleAgent 或其他 Harness。[Office Dify YAML](../../playbook/workbuddy/workbuddy-office-dify.yaml) 仅展示配置组合。

## 用 AgentX 测服务性能

AgentX 属于 `infer-engine`。选 `benchmark: agentx` 后，评测器用 `agentx-replay` 驱动发压。请设置 `evaluation.target` 和 `evaluation.workload`，不要把驱动填入 `evaluation.solver`。有限回放的会话数写在 `evaluation.workload.traces`。正式成绩还需核对测量条件和请求覆盖。

[快速入门](quick-start/agentx.zh-CN.md) · [AgentX 指南](benchmarks/agentx.zh-CN.md) · [AISBench](benchmarks/aisbench.zh-CN.md)

[返回用户手册](README.zh-CN.md) · [日常操作](usage.zh-CN.md) · [完整配置参考](config.zh-CN.md)

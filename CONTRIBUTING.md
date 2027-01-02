# 开发、评审与合入

从[开发入口](AGENTS.md)选取适用的专项规范。
按[架构决策与源码地图](ARCHITECTURE.md)定位入口，先用最小输入说明当前行为和预期差异。
例如修复续跑时重复计数，应同时核对最终结果和包含重试的累计值。

## 准备工作区

开发分支通常以 `develop` 为目标，维护分支以任务指定的目标为准。
先用 `git remote -v` 在本机确认哪个远端指向官方仓库，避免把 Fork 的默认分支当作基线。
以下示例假设官方远端名为 `upstream`，仅在新建分支时执行。

```bash
git status --short --branch
git fetch upstream develop
git switch -c docs/example upstream/develop --no-track
```

按 [package.json](package.json) 准备 Node.js 和 pnpm，在根目录执行 `pnpm install --frozen-lockfile`，安装时自动构建。
用 `node dist/cli.js --help` 检查本地构建，修改源码后执行 `pnpm build` 再验证 CLI。
容器内沿用 npm 和 `npm ci`。

## 确定改动范围

- 大功能、跨模块重构、共享接口或持久化格式变化，先确认设计和影响范围，再拆任务、实施、验收。已有设计覆盖时直接引用。记录路径和保留期见[文档规范](docs/AGENTS.md)。
- 设计说明要解决的问题、范围外事项、取舍、兼容性和失败后的恢复。按[评测可信度](docs/development/evaluation-integrity.md)检查会改变结论的反例。任务写清预期行为和验收条件，给实现保留选择空间。
- 小修复和文字调整可直接修改。先读契约、实现与相关测试，尽量用可观察行为说明修复，避免照抄实现写断言。

## TypeScript 代码风格

- 使用 ESM 和现有 `NodeNext` 配置；本地相对导入写 `.js` 扩展名，Node 内置模块使用 `node:` 前缀，纯类型使用 `import type` / `export type`。
- 保持 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` 等检查，不通过关闭规则规避类型问题。外部输入先用 `unknown` 接收并收窄，避免无依据的 `any`、类型断言和非空断言。
- 使用两个空格缩进、双引号和分号；文件为 UTF-8、LF，并以换行结束。遵循邻近代码，避免把无关格式化混入功能提交。
- 文件名使用 `kebab-case`，变量与函数使用 `camelCase`，类型与类使用 `PascalCase`；固定常量可用 `UPPER_SNAKE_CASE`。名称说明职责，避免含糊缩写。
- 对外接口和协议声明清晰的参数、返回类型；内部局部变量优先使用类型推断。区分字段缺省、`undefined` 和 `null`，遵循现有契约，不随意互换。
- 函数保持单一职责，按模块划分职责；共享逻辑在出现明确复用时抽取，避免为假设的扩展增加抽象。
- 异步工作使用 `async` / `await`；I/O 和长任务遵循接口传递 `AbortSignal`，取消时停止子进程或远端工作。资源通过 `try/finally`、`dispose()` 或 Cordis 生命周期释放。
- 异常包含可定位的上下文，包装异常时保留 `cause`；不吞掉异常或把失败伪装为成功。输出日志、配置、结果和轨迹时不得泄露 API key 等认证信息。
- 预热失败的调试信息只显示脱敏后的步骤和结构化错误原因，限制长度并保留末端原因。验证普通输出、错误分类和退出码不受调试开关影响。
- 使用 `node:path` 处理宿主路径；容器内路径明确使用 POSIX 语义。执行程序优先传独立的 executable / args，不把未经处理的输入拼成 shell 命令。
- 注释解释约束、原因和非显然的边界，不重复代码字面含义。变更公共类型、协议或结果结构时，检查对序列化、续跑和相关消费者的影响，遵循当前版本的契约。

## 按影响范围验证

从[验收指南](docs/development/verification.md)按场景选择用例，记录实际输入、可观察结果和证据范围。

| 改动 | 执行与检查 | 交付证据 |
| --- | --- | --- |
| 文档 | `node scripts/check-docs.mjs`，复核中英文、命令和示例 | 从入口走到目标，记录实际输出与未验证步骤 |
| 局部修复 | 例如 `pnpm test --run tests/integration/config-commands.test.ts` | 原失败输入、修复后结果及相邻失败路径 |
| 跨模块、契约或依赖 | 依次运行下方命令，依赖违规清单须为空 | 报告通过、失败及跳过项。涉及序列化时，按当前契约验证输入处理、续跑和离线重建 |
| 插件、运行时和部署 | [组件验收](docs/development/component-rules.md)、[运行时检查](docs/development/runtime-validation.md)及相关环境验证 | 标明真实 CLI、模拟端点、真实模型、Docker 或设备。打包变化还需验证实际安装包 |

```bash
pnpm check:dependencies
pnpm typecheck
pnpm build
pnpm test --run
```

可复用的测试数据放 `tests/fixtures/`，临时输出放 `.scratch/`。
涉及认证、外部服务、计费或删除的验证，先确认授权范围。
缺少环境时写出待验收步骤和预期结果。

<a id="git-commit-messages"></a>

## Git 提交规范

每次提交只做一件事。提交信息用一行英文概括变更，以对应的类型前缀开头。

| 前缀 | 适用场景 | 提交示例 |
| --- | --- | --- |
| `[feature]` | 新增或调整功能 | `[feature] Support random sampling with a fixed seed` |
| `[bug]` | 修复问题 | `[bug] Collect artifacts after a task is cancelled` |
| `[docs]` | 更新文档 | `[docs] Explain how to develop and load plugins` |

重构时根据改动目的选用 `[feature]` 或 `[bug]`。
实现细节和测试结果写入 PR 描述。提交信息中不添加作者署名，包括 `Author` 和 `Co-authored-by` 等尾注。

提交前分别用 `git diff` 和 `git diff --cached` 检查未暂存和已暂存的改动，避免覆盖或夹带无关修改。
不要提交密钥、真实认证配置、已安装的依赖、构建产物、缓存或临时测试文件，也不要强制添加已忽略的临时文件。

变更依赖时，同步更新 `package.json`、本地开发使用的 `pnpm-lock.yaml` 和容器使用的 `package-lock.json`。
运行 `npm install --package-lock-only --ignore-scripts` 可更新容器锁文件，无需重新安装本地依赖。
构建时会检查容器锁文件与依赖声明是否一致。

<a id="pull-request-titles-and-descriptions"></a>

## PR 标题和描述

PR 标题和描述统一使用英文。标题沿用 Git 提交的类型前缀，概括整项变更。
例如 `[docs] Simplify the GSM8K quick start and add a contributor guide`。

使用[英文 PR 模板](.github/pull_request_template.md)撰写描述，方便评审者复核以下内容。

- 改动解决什么问题，改动前后的行为有何差异，哪些行为必须保持不变。
- 如何复现，实际执行了哪些命令，预期结果与实际结果是否一致。附上可以分享的证据链接。
- 哪些检查失败、跳过或待验收，原因是什么，下一步如何验证。写法见[验收示例](docs/development/verification.md#示例进度中断是否意味着任务失败)。
- 有哪些兼容性风险，相关指南或示例在哪里。

<a id="from-draft-to-merge"></a>

## 从草稿到合入

1. **推送前**核对目标仓库和分支，运行 `git diff --check`，查看[工作流触发条件](.github/workflows)。
   区分本地检查、远端检查和 [GitCode 同步](docs/development/gitcode-sync.md)。
2. **迭代期间**保持 PR 为草稿。目标分支为 `develop` 时，用 `git diff --stat upstream/develop...HEAD` 核对已提交的变更范围。
   仅在获得授权后推送或创建 PR。
3. **请求评审前**确认验证结果覆盖最新提交。用户可见的行为发生变化时，同步更新指南和示例。
   列出仍需硬件或真实服务验证的事项。改动完成后，将 PR 标记为可评审。
4. **合入前**核对目标分支、最新提交、合并冲突、未解决的评审意见及必需检查的结果。
   追加提交后，重新执行受影响的检查。由具备合入权限且已获授权的维护者合入 PR，并在目标分支上核对结果。

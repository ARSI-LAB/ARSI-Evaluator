# 选择单次评测加载的资源

[English](resource-activation.md) | 简体中文 · [Solver 配置](solvers.zh-CN.md)

在 `evaluation.solver.config.resources.activation` 中指定本次交给 Solver 的资源。下例只加载 `review` Skill，不会连接声明的 MCP 服务。需要试用其余资源时，把对应值改为 `true` 并自行提供服务。

```yaml
evaluation:
  solver:
    name: qwencode
    config:
      resources:
        skills: [./skills/review, ./skills/legacy]
        mcpServers:
          - name: proof
            transport: http
            url: http://127.0.0.1:8100/mcp
        activation:
          skills/legacy: false
          mcpServers/proof: false
```

名称须与目录名或服务名一致。未列出的资源默认启用。映射不能为空，最多 1,024 个布尔值。未知名称、同一资源的重复别名、链接状态文件和冲突声明会在校验时报错。关闭资源不会绕过访问控制。已停用的输入仍参与声明和校验，请仅提供可信本地文件。

全局 `mcp: disabled` 与逐项停用可以同时使用。所有声明仍须通过校验，筛选后只要还存在启用的 MCP 服务，配置就会被拒绝。

使用 `resources.path` 时，也可在资源树根目录提供一份 `activation.json`，与 YAML 中的映射二选一。例如 `{"skills/legacy":false}` 会排除对应目录。文件中使用规范 ID，上限 64 KiB。插件开关对整个插件及其内嵌 Skill 生效。编辑插件文件和安装到个人账号需要分别操作。

通过 `solverCapabilities(name).activation` 查询支持的组名，使用 `aliases` 查询它们在磁盘上的名称。例如 Qwen Code 将 `extensions` 映射到 `plugins`，Pi 将 `plugins` 映射到 `extensions`。Codex 使用原生 TOML 中的插件及 MCP 显式开关。Dify 工作流不提供此映射。

SDK 的 `resolveSolverResources` 返回生效的 `path` 与 `servers`。可选的 `inventoryPath` 保留完整文件供本地编辑，不应直接交给工作节点或打包分发。该机制只选择本次显式提供的输入，无法覆盖内置工具、其他搜索路径里的同名副本或宿主自己的设置。

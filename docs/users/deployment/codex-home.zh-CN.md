# Codex 评测

[English](codex-home.md) | 中文

## 可选的原生资源

指定已安装的可执行程序不会自动导入个人目录。省略 `resources` 即可按普通方式运行。下面是替换现有评测 YAML 中 `evaluation` 的示例。请只包含实际要使用的项目。

```yaml
evaluation:
  solver:
    name: codex
    config:
      runtime: { version: "0.177.3" }
      resources:
        skills: [./skills/check]
        plugins: [./plugins/arithmetic]
        subagents: [./subagents/inspector]
        nativeConfig: ./native/config.toml
        mcpServers:
          - name: proof
            transport: http
            url: http://127.0.0.1:37429/mcp
```

路径相对于 YAML 所在目录。技能目录包含 `SKILL.md`，插件包含本地清单和内容，角色目录包含 `agent.toml`。MCP 服务需从实际运行环境可达。仅提供允许的设置，例如 `[agents]` 下的 `max_threads = 3`。请勿提交个人目录或认证文件。也可以使用 `resources: { path: ./resources }` 指向整理好的资源树。禁止重复声明同一输入。

使用 `arsi-evaluator run experiment.yaml`。检查运行清单、工具记录和服务端回执。Solver 负责校验并在隔离的会话中加载资源，不向用户安装写回。若使用 ARSI 捕获或应用资源，请在其 Application 层执行预览、确认及回滚。

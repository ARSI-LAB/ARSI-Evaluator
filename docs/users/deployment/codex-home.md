# Codex evaluation

English | [中文](codex-home.zh-CN.md)

## Optional native resources

Selecting an installed program does not import personal files. Omit `resources` for a regular run. Replace the `evaluation` block of an experiment with the example below and keep just the inputs you need.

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

Paths are relative to the YAML file. Provide a Skill with `SKILL.md`, a plugin with a local manifest and contents, and an agent directory with `agent.toml`. The MCP endpoint must be reachable from the run environment. Supply supported settings only, for example `max_threads = 3` under `[agents]`. Keep credentials and personal directories out of these inputs. A prepared tree can also be specified with `resources: { path: ./resources }`. Avoid declaring an input twice.

Run `arsi-evaluator run experiment.yaml`. Check the manifest, tool records and server receipts. The Solver validates and stages resources for an isolated session. It does not update installed files. If using ARSI, capture, preview, confirmation and rollback belong to its Application.

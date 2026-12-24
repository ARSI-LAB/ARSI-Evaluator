# Select resources for a run

English | [简体中文](resource-activation.zh-CN.md) · [Solver configuration](solvers.md)

Use `evaluation.solver.config.resources.activation` to change which declared inputs reach a Solver. This example runs with only the `review` Skill. It does not contact the declared MCP server. To test the other inputs, change the corresponding values to `true` and provide the service yourself.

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

Names match directories or server names exactly. Omitted entries default to enabled. The map must be nonempty and contain at most 1,024 boolean values. Unknown names, aliases for the same entry, linked state files and conflicting declarations fail validation. Access controls remain in force even if a resource is disabled. A disabled input is still a declared input, so supply only trusted local files.

You may combine `mcp: disabled` with individual deactivations. All declarations must pass validation. Any MCP server still active after selection causes a configuration error.

When using `resources.path`, you can supply a single `activation.json` at the tree root instead of the YAML map. For example, `{"skills/legacy":false}` omits that directory. Use canonical IDs for the file. The limit is 64 KiB. A plugin switch covers the entire plugin including nested Skills. Changing plugin files and installing a package into a personal account are separate operations.

Query `solverCapabilities(name).activation` for accepted groups and `aliases` for their on-disk names. For example, Qwen Code maps `extensions` to `plugins`, and Pi maps `plugins` to `extensions`. Codex uses the explicit native TOML plugin and MCP switches. Dify workflows do not expose this selection map.

The SDK returns the effective `path` and `servers` from `resolveSolverResources`. An optional `inventoryPath` retains the full file inventory for local editing. Never pass that directory directly to a worker or bundle it for distribution. Selection affects explicit run inputs only. It cannot override built-in tools, shadow copies in another search directory or a host application's own settings.

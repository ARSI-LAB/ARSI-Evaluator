import { describe, expect, it } from "vitest";
import { resolveRuntimeProject } from "../../src/domains/harness/solvers/git-project.js";
import { checkoutEnvironment } from "../../src/domains/harness/solvers/git-checkout.js";
import { loadNetworkConfig } from "../../src/config/network.js";
import { resolveSolverResources } from "../../src/domains/harness/solvers/resolve-resources.js";

describe("project source selection", () => {
  it("uses only the configured host proxy and Git mirror for HTTPS checkouts", async () => {
    const { settings } = await loadNetworkConfig("playbook/network/official.yaml", {});
    settings.proxy.host.https = "http://proxy.invalid:1234";
    settings.sources.github.repository = "https://mirror.invalid/git";
    const env = checkoutEnvironment(settings);
    expect(env).toMatchObject({
      HTTPS_PROXY: "http://proxy.invalid:1234", GIT_CONFIG_KEY_0: "url.https://mirror.invalid/git/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/", GIT_ALLOW_PROTOCOL: "https", GIT_TERMINAL_PROMPT: "0",
    });
    expect(env).not.toHaveProperty("NPM_CONFIG_REGISTRY");
    expect(env).not.toHaveProperty("GIT_SSH_COMMAND");
  });
  it("stops canceled source and resource requests before creating a staging directory", async () => {
    const signal = AbortSignal.abort();
    const repository = { git: "https://example.invalid/project", ref: "main" };
    await expect(resolveRuntimeProject({ repository }, signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(resolveSolverResources("codex", { skills: [repository] }, ".", {}, signal)).rejects.toMatchObject({ name: "AbortError" });
  });
  it("keeps local runtime input intact", async () => {
    const runtime = { path: "./source" };
    expect(await resolveRuntimeProject(runtime)).toBeUndefined();
    expect(runtime.path).toBe("./source");
  });
  it("rejects mixed sources and unsafe Git selectors without contacting an upstream", async () => {
    const spec = { git: "https://example.invalid/repo.git", ref: "main" };
    await expect(resolveRuntimeProject({ repository: spec, version: "latest" })).rejects.toThrow(
      /one runtime/,
    );
    for (const extra of [
      { git: "file:///repo" },
      { git: "https://person@example.invalid/repo" },
      { ref: "--upload-pack" },
      { path: "a/../b" },
      { path: ".git" },
      { submodules: "yes" },
    ]) {
      await expect(resolveRuntimeProject({ repository: { ...spec, ...extra } })).rejects.toThrow();
    }
  });
});

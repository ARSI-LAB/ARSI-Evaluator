import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { executionAccess } from "../../src/core/validation/environment-access.js";
import { readProcess } from "../../src/infrastructure/process/output.js";
import { HarborShellVerifier } from "../../src/domains/harness/verifiers/shell.js";
import { digestAsset } from "../../src/domains/harness/verifiers/shell-assets.js";
import { subscription } from "../../src/runtimes/shared/subscription.js";
import type { EnvironmentSession } from "../../src/core/contracts/environment.js";

// Use a dedicated Docker daemon. The operator-supplied image needs bash,
// setsid, pgrep and Python 3. No model or real login is involved.
const image = process.env.EVALUATOR_DOCKER_TEST_IMAGE;
const enabled = process.env.EVALUATOR_HARBOR_DOCKER_TESTS === "1" && Boolean(image);

test.skipIf(!enabled).each(["live", "background", "dead", "restart", "credential", "private-inherited",
  "cancel", "timeout", "timeout-force", "verify-timeout", "incomplete", "exception"])(
  "shared service continuity and cleanup (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "live-service-"));
    const signal = AbortSignal.timeout(150_000);
    const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "products") };
    const env = new DockerEnvironment();
    const ids: string[] = [];
    const docker = (...args: string[]) => runDockerCommand("docker", args, { signal: AbortSignal.timeout(15_000) });
    const volumes: string[] = [];
    const track = async (s: EnvironmentSession) => {
      ids.push(s.id);
      const mounts = await docker("inspect", "--format", '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', s.id);
      volumes.push(...mounts.stdout.split(/\s+/u).filter(Boolean));
    };
    const run = async (s: EnvironmentSession, script: string, active = signal, privateInput = false) =>
      readProcess(await s.start({ executable: "bash", args: ["-ec", script], cwd: "/app", env: {}, input: null,
        ...(privateInput && { env: { TEST_PRIVATE: "fixture" }, privateEnv: ["TEST_PRIVATE"] }) }, active), active);
    try {
      const spec = await env.materialize({ sharedLogs: true, network: "bridge", workdir: "/app",
        image: image!, initialFiles: [], runtime: [] }, signal);
      const session = await env.prepare(spec, paths, executionAccess, signal);
      try {
        await track(session);
        const identity = async () => (await docker("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", session.id)).stdout.trim();
        const before = await identity();
        if (mode === "cancel" || mode === "timeout" || mode === "timeout-force") {
          const controller = new AbortController();
          const active = mode === "cancel" ? controller.signal : AbortSignal.timeout(1800);
          const script = mode === "timeout"
            ? "echo ok >/app/proof; nohup setsid python3 -m http.server 8765 --bind 127.0.0.1 </dev/null >/tmp/http.log 2>&1 & exec sleep 60"
            : "trap '' TERM; exec sleep 60";
          const child = await session.start({ executable: "bash", args: ["-ec", script], cwd: "/app", env: {}, input: null }, active);
          if (mode === "cancel") controller.abort();
          await child.done;
          if (mode === "cancel") return;
        } else {
          let released = false;
          const lease = await subscription({
            model: { name: "fixture", api: null, provider: null, endpoint: null },
            native: { source: "fixture", async acquire() {
              return { files: { "auth.json": "dummy" }, secrets: ["dummy"], async release() { released = true; } };
            } },
          }, session, "/opt/evaluator-agent/state/check", signal);
          const start = await run(session, `test ! -e /tests/test.sh
            test ! -e /tests/.verifier-cache
            echo stale >/logs/verifier/stale
            ${mode === "background" || mode === "live" ? 'test "$TEST_PRIVATE" = fixture; unset TEST_PRIVATE' : ""}
            mkdir -p /opt/evaluator-agent/state/check
            echo dummy >/opt/evaluator-agent/state/check/auth.json
            echo ok >/app/proof
            ${mode === "credential" ? "export FIXTURE_API_KEY=dummy" : ""}
            ${mode === "dead" ? ":" : `nohup ${mode === "background" ? "" : "setsid "}python3 -m http.server 8765 --bind 127.0.0.1 </dev/null >/tmp/http.log 2>&1 &`}
            sleep .4`, signal, ["background", "live", "private-inherited"].includes(mode)).finally(() => lease?.dispose());
          expect(released).toBe(true);
          expect(start.code, start.stderr).toBe(0);
        }
        if (mode === "restart") await docker("restart", "-t", "1", session.id);
        if (mode === "credential" || mode === "private-inherited" || mode === "restart") {
          await expect(session.enterPrivateAccess!("bridge", signal)).rejects.toMatchObject({ code: "ENV_SERVICE_STATE_LOST" });
          return;
        }
        await session.enterPrivateAccess!("bridge", signal);
        expect(session.metadata).toMatchObject({ materials: "private", restartedAfterAbort: mode === "timeout-force" });
        if (mode !== "timeout-force") expect(await identity()).toBe(before);
        else expect(await identity()).not.toBe(before);
        expect((await run(session, "test ! -e /logs/verifier/stale && test ! -e /tests/test.sh")).code).toBe(0);
        if (mode === "exception") throw new Error("fixture failure");
        if (mode === "verify-timeout") {
          await run(session, "sleep 60", AbortSignal.timeout(900)).catch(() => {});
          return;
        }
        await mkdir(join(root, "tests"));
        await writeFile(join(root, "tests", "test.sh"), `#!/bin/bash -e
          case "$-" in *e*) ;; *) exit 90 ;; esac
          set -u
          test ! -f /opt/evaluator-agent/state/check/auth.json
          ${mode === "live" ? "pgrep -x python3" : ":"}
          if python3 -c "import urllib.request as u; assert u.urlopen('http://127.0.0.1:8765/proof',timeout=3).read().strip()==b'ok'"; then
            echo 1 >/logs/verifier/reward.txt
          else
            echo 0 >/logs/verifier/reward.txt
          fi`);
        const verifier = new HarborShellVerifier({ plans: [{ unitIds: ["fixture"], assets: [], env: {}, requireCtrf: mode === "incomplete" }] });
        const result = verifier.verify({ descriptor: { id: "fixture", taskDir: root } }, session, signal);
        if (mode === "incomplete")
          await expect(result).rejects.toMatchObject({ code: "VERIFIER_RESULT_INCOMPLETE", evidence: { rewards: { reward: 1 } } });
        else expect((await result).rewards.reward).toBe(["live", "background", "timeout"].includes(mode) ? 1 : 0);
        if (mode === "background") {
          const cache = join(root, "cache");
          await mkdir(cache);
          await writeFile(join(cache, "corpus"), "fixture");
          const sha256 = await digestAsset(cache, signal);
          const check = new HarborShellVerifier({ plans: [{ unitIds: ["fixture"], assets: [{
            kind: "dataset", name: "data", source: "https://example.org/data", revision: "r1", download: false,
            cache: "cache", sha256, links: [], requiredFiles: ["corpus"],
          }], env: {}, requireCtrf: false }] }, { services: {}, configDirectory: root, resolvePath: path => join(root, path) });
          await writeFile(join(root, "tests", "test.sh"), `#!/bin/bash -e
            test "$(cat /tests/.verifier-cache/data/corpus)" = fixture
            echo 0 >/logs/verifier/reward.txt
            echo '{"reward":1}' >/logs/verifier/reward.json`);
          const value = { descriptor: { id: "fixture", taskDir: root } };
          expect((await check.verify(value, session, signal)).rewards.reward).toBe(1);
          expect((await run(session, "mkdir /logs/verifier/ctrf.json")).code).toBe(0);
          await expect(verifier.verify({ ...value, testsInImage: true }, session, signal))
            .rejects.toMatchObject({ code: "VERIFY_EXEC_FAILED" });
          await run(session, "rmdir /logs/verifier/ctrf.json");
        }
        expect((await run(session, "test -f /tests/test.sh")).code).toBe(0);
        await session.quiesce!(signal);
        if (mode !== "background") expect(await readFile(join(paths.validation, "reward.txt"), "utf8")).toMatch(/^[01]\n$/u);
      } catch (error) {
        if (mode !== "exception" || !(error instanceof Error) || error.message !== "fixture failure") throw error;
      } finally { await session.dispose(AbortSignal.timeout(45_000)); }
    } finally {
      try {
        for (const id of ids) expect((await docker("ps", "-aq", "--filter", "id=" + id)).stdout.trim()).toBe("");
        for (const name of volumes) expect((await docker("volume", "ls", "-q", "--filter", "name=^" + name + "$")).stdout.trim()).toBe("");
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }, 210_000);

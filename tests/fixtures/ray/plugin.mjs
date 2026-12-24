import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { buildFileManifest, fingerprintConfig } from 'arsi-evaluator';
export const inject = ['evaluator'];
const source = { source: 'ray-fixture', revision: 'v1', files: [], metadata: {} };
export function apply(ctx) {
  ctx.evaluator.registerProfile({ id: 'ray-fixture', role: 'benchmark', protocol: 'harness' });
  ctx.evaluator.register('benchmark', 'ray-fixture', value => value, (config, runtime) => ({
    async planRun(refs, _source, signal) {
      const tasks = [];
      for (const ref of refs) { signal.throwIfAborted(); tasks.push(await this.prepare(ref)); }
      return { units: tasks, preparation: { defaultTimeoutSeconds: config.preparationTimeoutSeconds ?? 120 }, policy: { version: 'batch-v1', source: 'ray-fixture' } };
    },
    async resolveSource(locked) {
      if (config.failDownloadOnce && !locked && !process.env.EVALUATOR_NODE_CONFIG) {
        if (!/^[a-f0-9]{24}$/.test(config.failDownloadOnce)) throw new Error('Invalid fixture marker');
        const marker = runtime.resolvePath('download-' + config.failDownloadOnce + '.marker');
        try {
          await writeFile(marker, 'failed', { flag: 'wx' });
          throw Object.assign(new Error('fixture dataset connection reset'), { code: 'ECONNRESET' });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      return source;
    },
    async *enumerate() { for (let i = 0; i < 6; i++) yield { id: `task-${i}`, recordKey: i }; },
    async prepare(ref) {
      if (config.failNodePreparation && process.env.EVALUATOR_NODE_CONFIG && ref.id === 'task-1') throw new Error('Injected node preparation failure');
      if (config.imagePreparation) {
        const context = runtime.resolvePath(`contexts/${ref.id}`);
        await mkdir(context, { recursive: true });
        await writeFile(join(context, 'Dockerfile'), `FROM node:24.22.1-bookworm-slim\nWORKDIR /workspace\nRUN echo ${ref.id} > /task-marker\n`);
        const manifest = await buildFileManifest(context, []);
        return { id: ref.id, input: { id: ref.id, prompt: 'Write durable evidence' }, verification: {},
          solveEnv: { workdir: '/workspace', image: null, initialFiles: [], runtime: [],
            build: { context, dockerfile: 'Dockerfile', sourceHash: fingerprintConfig(manifest.files) } }, verifyEnv: null, transfer: null };
      }
      return { id: ref.id, input: { id: ref.id, prompt: 'Write durable evidence' }, verification: {}, solveEnv: { workdir: '.', image: null, initialFiles: [], runtime: [] }, verifyEnv: null, transfer: null }; },
    async verify() { return { score: 1, passed: true, details: {} }; },
  }));
  ctx.evaluator.registerComponent({ id: "harness.solver@1", accepts: value => typeof value?.solve === "function" }, 'ray-fixture', value => value, (config, runtime) => ({
    requirements: () => [],
    ...(config.installRuntime ? { async runtimeInstallation() { return { id: 'ray-warmup-fixture', files: [],
      commands: [{ executable: 'node', args: ['-e', "require('node:fs').writeFileSync('installed', 'ready')"] }],
      probes: [{ executable: 'node', args: ['-e', "if(require('node:fs').readFileSync('installed','utf8')!=='ready') throw Error('missing installation')"] }] }; } } : {}),
    ...(config.candidate === undefined ? {} : { async provenance() { return { bundle: config.candidate }; } }),
    async solve(input, _session, context) {
      if (Object.values(process.env).includes(runtime.services[runtime.serviceName].auth.value)) throw new Error('Model credential inherited through worker environment');
      if (config.countSolves) {
        const path = join(runtime.configDirectory, 'solve-count.txt');
        const count = Number(await readFile(path, 'utf8').catch(error => error.code === 'ENOENT' ? '0' : Promise.reject(error)));
        await writeFile(path, String(count + 1));
      }
      const event = complete => {
          const key = context.key;
          const sequence = complete ? [1, 2] : [1];
          const timestamp = "2026-09-18T00:00:00.000Z";
          return JSON.stringify({
            schema_version: "ATIF-v1.7", session_id: key.attemptId, trajectory_id: key.attemptId,
            agent: { name: "fixture", version: "1" }, final_metrics: { total_steps: sequence.length },
            steps: sequence.map(step_id => ({ step_id, timestamp, source: "agent", message: "fixture" })),
            extra: { revision: sequence.length, started_at: timestamp, ended_at: timestamp, run_id: key.runId,
              task_id: key.unitId, attempt_id: key.attemptId, complete, status: complete ? "completed" : "running" },
          });
        };
      await writeFile(join(context.paths.execution, 'trajectory.json'), event(false));
      await writeFile(join(context.paths.products, 'worker.json'), JSON.stringify({ hostname: hostname(), pid: process.pid, unitId: input.id }));
      if (config.crashOnce) {
        let crash = false;
        try { await writeFile(join(runtime.configDirectory, 'crash-once.marker'), input.id, { flag: 'wx' }); crash = true; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (crash) process.exit(17);
      }
      let wait = Boolean(config.waitAlways);
      if (config.waitOnce) {
        try { await writeFile(join(runtime.configDirectory, 'wait-once.marker'), 'started', { flag: 'wx' }); wait = true; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      if (wait) await new Promise((resolve, reject) => {
        if (context.signal.aborted) reject(context.signal.reason);
        else context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
      });
      await writeFile(join(context.paths.execution, 'trajectory.json'), event(true));
      await writeFile(join(context.paths.execution, 'session.jsonl'), '{"fixture":true}\n');
      return { finalText: 'done', usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
    },
  }));
}

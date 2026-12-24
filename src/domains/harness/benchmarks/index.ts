import { patchReplay, replayOptions } from "./patch-replay.js";
import { patchSource } from "./patch-source.js";
import { requirements } from "../diagnostics.js";
import { reporting } from "../reporting.js";
import { harnessConfiguration, harnessOptions } from "../configuration.js";
import { solverContract, verifierContract } from "../contracts.js";
import { componentValue } from "../../../core/contracts/component.js";
import { harnessProtocol } from "./protocol.js";
import type { Context } from "@deepseek-ai/cordis";
import { DefinedBenchmark } from "./definitions/defined-benchmark.js";
import { DEFINED_BENCHMARKS } from "./definitions/index.js";
import { HarborBenchmark, parseHarborConfig } from "./protocols/harbor/index.js";
import { LocalRecordSource } from "../../../infrastructure/datasets/sources/local/files-source.js";
import { LocalZipJsonSource } from "../../../infrastructure/datasets/sources/local/zip-json-source.js";
import { localDatasetConfig, rejectLocalDatasetTransport } from "../../shared/benchmarks/local-data.js";
import { HuggingFaceFilesSource } from "../../../infrastructure/datasets/sources/huggingface/files-source.js";
import { HttpZipJsonSource } from "../../../infrastructure/datasets/sources/http/zip-json-source.js";
import { dropDefinition, DROP_ARCHIVE_URL } from "./definitions/drop.js";
import { expectRecord, rejectUnknown, expectNonEmptyString } from "../../../core/validation/input.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { type PluginFactoryContext } from "../../../core/contracts/plugin.js";
import { readProfileDirectory } from "../../../infrastructure/profiles/read.js";
import { harborConfigTransport } from "./protocols/harbor/config-transport.js";
import { OfficeQAProV2Benchmark, parseOfficeQAProV2Config } from "./definitions/officeqa-pro-v2/index.js";

export async function apply(ctx: Context): Promise<void> {
  ctx.evaluator.registerDomain({ name: "harness", version: "3", reporting, diagnostics: { requirements },
    configuration: { ...harnessConfiguration, benchmarkServiceFields: ["judgeService"],
      validateServices({ components: { solver, verifier }, user, service, services }) {
        if (!solver || !verifier) return;
        // A Python verifier receives only a base URL, with no protocol negotiation.
        if (service && verifier.service === service && verifier.name === "harbor-python" &&
            user.services[service]?.gateway && user.services[service]?.api === undefined &&
            Reflect.get(Object(services[service]), "api") !== "openai-completions") {
          throw new TypeError(`services.${service} is shared by ${solver.name} and harbor-python. Use separate services on the same gateway for incompatible protocols or set api explicitly if both support it`);
        }
      }
    },
    components: { solver: { contract: solverContract, runtime: true, default: "simpleagent", service: "required", serviceOptionalFor: ["custom"] },
      verifier: { contract: verifierContract, required: false } },
    results: { codec: harnessProtocol.codec }, execution: { create: () => harnessProtocol },
  });
  ctx.evaluator.registerDomain({ name: "patch-replay", version: "1", components: {},
    results: { codec: patchReplay.codec }, execution: { create: () => patchReplay },
    configuration: {
      normalize({ source, evaluation }) {
        if (source.services !== undefined || source.gateways !== undefined)
          throw new TypeError("patch-replay does not use model services");
        return { protocolOptions: replayOptions(evaluation) };
      },
      validateOptions: replayOptions,
      validateResolved(config) {
        if (config.scheduler.name !== "local")
          throw new TypeError("patch-replay requires the local scheduler to read the source run");
      },
    },
  });
  for (const profile of await readProfileDirectory(new URL("./profiles/", import.meta.url))) ctx.evaluator.registerProfile(profile);
  ctx.evaluator.register("benchmark", "officeqa-pro-v2", parseOfficeQAProV2Config, (config, runtime) =>
    new OfficeQAProV2Benchmark({ ...config, cacheDir: runtime.resolvePath(config.cacheDir),
      ...(config.localPath === undefined ? {} : { localPath: runtime.resolvePath(config.localPath) }) }, undefined, undefined, runtime.network, runtime.imageConfigFingerprint),
    { nodeLocal: { cacheDir: "cache", dockerExecutable: "docker" }, secretFields: ["hfToken"], validate: rejectLocalDatasetTransport });
  ctx.evaluator.register("benchmark", "drop", value => {
    const config = expectRecord(value, "drop");
    rejectUnknown(config, ["cacheDir", "localPath"], "drop");
    return { cacheDir: expectNonEmptyString(config.cacheDir ?? ".cache/drop", "drop.cacheDir"), ...localDatasetConfig(config) };
  }, (config, runtime) => new DefinedBenchmark(dropDefinition, config.localPath === undefined ? new HttpZipJsonSource(runtime.resolvePath(config.cacheDir), {
    url: DROP_ARCHIVE_URL,
    sha256: "39d2278a29fd729de301b111a45f434c24834f40df8f4ff116d864589e3249d6",
    selections: { train: "drop_dataset/drop_dataset_train.json", test: "drop_dataset/drop_dataset_dev.json" },
  }, runtime.network) : new LocalZipJsonSource(runtime.resolvePath(config.localPath), {
    train: "drop_dataset/drop_dataset_train.json", test: "drop_dataset/drop_dataset_dev.json",
  }), { network: runtime.network, dockerExecutable: "docker" }), { nodeLocal: { cacheDir: "cache" }, validate: rejectLocalDatasetTransport });
  ctx.evaluator.register(
    "benchmark",
    "harbor",
    parseHarborConfig,
    (config, runtime) => {
      const replay = runtime.protocolOptions?.sourceRun === undefined ? null : replayOptions(runtime.protocolOptions);
      const options = replay ? {} : harnessOptions(runtime.protocolOptions);
      if (config.grading && (runtime.environmentName !== "docker" || options.scoreAfterSolveTimeout === false ||
        runtime.components?.has("verifier") || options.includeTaskAnswer ||
        (options.solveTimeoutSeconds ?? 3000) !== 3000 || (options.verifyTimeoutSeconds ?? 3000) !== 3000))
        throw new TypeError("Locked patch grading requires Docker, the task verifier and scoring after timeout");
      if (replay && !config.grading) throw new TypeError("Benchmark does not support patch replay");
      const benchmark = new HarborBenchmark({ ...config, cacheDir: runtime.resolvePath(config.cacheDir),
        ...(config.source?.kind === "local" ? { source: { ...config.source, path: runtime.resolvePath(config.source.path) } } : {}) },
        undefined, runtime.components?.has("verifier") ? componentValue(runtime.components, "verifier", verifierContract) : undefined,
        options, runtime.hardware, runtime.network);
      return replay ? patchSource(benchmark, runtime.resolvePath(replay.sourceRun)) : benchmark;
    },
    harborConfigTransport,
  );
  for (const { definition, source } of DEFINED_BENCHMARKS) {
    const name = definition.name;
    const requiresJudge = ["healthbench", "simpleqa", "math500"].includes(name);
    const supportsSolveNetwork = name === "mmlu_pro";
    ctx.evaluator.register(
      "benchmark",
      name,
      (value: unknown) => {
        const config = expectRecord(value, name);
        rejectUnknown(config, ["cacheDir", "hfToken", "dockerExecutable", "localPath",
          ...(requiresJudge ? ["judgeService"] : []), ...(supportsSolveNetwork ? ["solveNetwork"] : [])], name);
        if (config.solveNetwork !== undefined && config.solveNetwork !== "model-api") {
          throw new TypeError(`${name}.solveNetwork must be model-api`);
        }
        const cacheDir = expectNonEmptyString(config.cacheDir ?? ".cache/huggingface", `${name}.cacheDir`);
        const dockerExecutable = expectNonEmptyString(config.dockerExecutable ?? "docker", `${name}.dockerExecutable`);
        return { cacheDir, dockerExecutable, ...localDatasetConfig(config),
          ...(config.solveNetwork === "model-api" ? { solveNetwork: "model-api" as const } : {}),
          ...(config.hfToken === undefined ? {} : { hfToken: expectNonEmptyString(config.hfToken, `${name}.hfToken`) }),
          ...(requiresJudge ? { judgeService: expectNonEmptyString(config.judgeService, `${name}.judgeService`) } : {}) };
      },
      (config, runtime) => {
        if (config.solveNetwork !== undefined && runtime.environmentName !== "docker") {
          throw new EvaluatorError("CONFIG_INVALID", "mmlu_pro solveNetwork: model-api requires environment: docker");
        }
        return new DefinedBenchmark(
          definition,
          config.localPath === undefined
            ? new HuggingFaceFilesSource(runtime.resolvePath(config.cacheDir), name, source, config.hfToken ?? process.env.HF_TOKEN, undefined, runtime.network)
            : new LocalRecordSource(runtime.resolvePath(config.localPath), source),
          { network: runtime.network, dockerExecutable: config.dockerExecutable,
            ...(config.solveNetwork === undefined ? {} : { solveNetwork: config.solveNetwork }),
            ...(config.judgeService === undefined ? {} : { judgeService: config.judgeService, judge: requireJudgeService(runtime, config.judgeService) }) },
        );
      },
      { nodeLocal: { cacheDir: "cache", dockerExecutable: "docker" }, secretFields: ["hfToken"], validate: rejectLocalDatasetTransport },
    );
  }
}

function requireJudgeService(runtime: PluginFactoryContext, name: string) {
  const binding = runtime.services[name];
  if (!binding) throw new TypeError(`Judge service ${name} is unavailable; declare it in services and provide its credentials`);
  return binding;
}

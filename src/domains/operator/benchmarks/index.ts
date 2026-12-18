import { reporting } from "../reporting.js";
import { operatorProtocol, operatorCodec } from "./protocol.js";
import type { Context } from "@deepseek-ai/cordis";
import { readProfileDirectory } from "../../../infrastructure/profiles/read.js";
import { KernelBenchmark, parseKernelConfig } from "./kernel/index.js";

export async function apply(ctx: Context): Promise<void> {
  ctx.evaluator.registerDomain({ name: "operator", version: "3", reporting,
    components: {}, results: { codec: operatorCodec }, execution: { create: (_, source) => operatorProtocol(source) },
    configuration: {
    normalize({ source, evaluation, benchmark }) {
      if (Object.keys(evaluation).length || source.services !== undefined || benchmark.scenario !== undefined)
        throw new TypeError("Operator uses local candidates and its profile, without services, components or scenario");
      return { document: source };
    } },
  });
  for (const profile of await readProfileDirectory(new URL("./profiles/", import.meta.url))) ctx.evaluator.registerProfile(profile);
  ctx.evaluator.register("benchmark", "kernel", parseKernelConfig, (config, runtime) =>
    new KernelBenchmark({ ...config, manifest: runtime.resolvePath(config.manifest),
      profiling: { ...config.profiling, ...(config.profiling.cacheDir === undefined ? {} : { cacheDir: runtime.resolvePath(config.profiling.cacheDir) }) } }, runtime.hardware));
}

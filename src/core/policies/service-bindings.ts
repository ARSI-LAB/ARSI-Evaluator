import type { EffectiveConfig, ExecutionConfig, ModelConfig, RuntimeAuth } from "../contracts/config.js";
import { expectNonEmptyString } from "../validation/input.js";

export function runtimeSelection(experiment: EffectiveConfig) {
  return experiment.runtimeSlot ? experiment.components[experiment.runtimeSlot] : undefined;
}

/** Pure references check, shared by configuration loading and standalone assembly. */
export function assertServiceBindings(config: ExecutionConfig): void {
  const experiment = config.experiment;
  const routes: Array<[string, unknown]> = Object.entries(experiment.components)
    .map(([name, component]) => ["components." + name + ".service", component.service]);
  for (const key of experiment.benchmarkServiceFields ?? []) routes.push(["benchmark.config." + key, experiment.benchmark.config[key]]);
  for (const [field, value] of routes) {
    if (value === undefined) continue;
    const name = expectNonEmptyString(value, field);
    if (!Object.hasOwn(experiment.services, name)) throw new TypeError(`${field} references unknown service ${name}`);
    if (experiment.services[name]?.nativeAuth) {
      if (field !== "components." + experiment.runtimeSlot + ".service") throw new TypeError(`${field} cannot use native authentication`);
      continue;
    }
    if (!Object.hasOwn(config.auths, name)) throw new TypeError(`${field} service ${name} has no credentials`);
  }
}

export function runtimeBinding(config: ExecutionConfig): { service: string; model: ModelConfig; auth: RuntimeAuth } {
  const service = runtimeSelection(config.experiment)?.service;
  if (service === undefined) throw new TypeError("This runtime requires a model service");
  const model = config.experiment.services[service];
  const auth = config.auths[service];
  if (!model || !auth) throw new TypeError("Runtime references unknown service " + service);
  return { service, model, auth };
}

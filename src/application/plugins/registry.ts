import type { HardwareKind } from "../../core/contracts/hardware.js";
import type { PhaseTimeoutOverrides } from "../../core/contracts/task.js";
import { Service, type Context } from "@deepseek-ai/cordis";

import type { EffectiveConfig, ModelConfig, RuntimeAuth, Selection } from "../../core/contracts/config.js";
import type { Benchmark } from "../../core/contracts/benchmark.js";
import type { Environment } from "../../core/contracts/environment.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { Reporter } from "../../core/contracts/reporter.js";
import type { RunStore } from "../../core/contracts/run-store.js";
import type { TaskScheduler } from "../../core/contracts/scheduler.js";
import type { Solver } from "../../core/contracts/solver.js";
import type { Verifier } from "../../core/contracts/verifier.js";
import { parseConfigProfile, type ConfigProfile, type ResolvedProfiles } from "../../config/profile-schema.js";
import type { PluginConfigTransport } from "../../core/contracts/config-transport.js";

import type { PluginRole, RoleImplementations, PluginConfigValidator, PluginFactory, FactoryContext, PreparedPlugin, PluginFactoryContext } from "../../core/contracts/plugin.js";
import type { StoreDecoratorFactory } from "../../core/contracts/plugin-extension.js";
import type { ExperimentCommands } from "../../core/contracts/experiment-commands.js";
import type { InferenceTargetAdapter } from "../../core/contracts/inference-target.js";

type Registration<R extends PluginRole = PluginRole> = {
  role: R;
  name: string;
  validate: PluginConfigValidator<unknown>;
  factory: PluginFactory<R, unknown>;
  transport?: PluginConfigTransport;
  commands?: ExperimentCommands<unknown, PluginRole>;
  target?: InferenceTargetAdapter;
};

declare module "@deepseek-ai/cordis" {
  interface Context {
    evaluator: EvaluatorRegistry;
  }
}

export class EvaluatorRegistry extends Service {
  protected readonly registrations = new Map<string, Registration>();
  private readonly storeDecorators = new Map<string, { validate: PluginConfigValidator<unknown>; factory: StoreDecoratorFactory<unknown> }>();
  private readonly profileRegistrations = new Map<string, ConfigProfile>();

  constructor(ctx: Context) {
    super(ctx, "evaluator");
  }

  registerStoreDecorator<T>(name: string, validate: PluginConfigValidator<T>, factory: StoreDecoratorFactory<T>): () => Promise<void> {
    if (!name.trim()) throw new TypeError("Store decorator name must not be empty");
    return this.ctx.effect(() => {
      if (this.storeDecorators.has(name)) throw new TypeError(`Duplicate store decorator: ${name}`);
      const entry = { validate, factory: factory as StoreDecoratorFactory<unknown> };
      this.storeDecorators.set(name, entry);
      return () => { if (this.storeDecorators.get(name) === entry) this.storeDecorators.delete(name); };
    }, `evaluator.registerStoreDecorator(${JSON.stringify(name)})`);
  }

  storeDecoratorNames(): string[] { return [...this.storeDecorators.keys()]; }

  prepareStoreDecorator(name: string, config: unknown) {
    const entry = this.storeDecorators.get(name);
    if (!entry) throw new TypeError(`Unknown store decorator: ${name}`);
    const validated = entry.validate(config);
    return (runtime: PluginFactoryContext) => entry.factory(validated, runtime);
  }

  registerProfile(value: ConfigProfile): () => Promise<void> {
    const profile = parseConfigProfile(value);
    const key = `${profile.role}:${profile.id}`;
    return this.ctx.effect(() => {
      if (this.profileRegistrations.has(key)) throw new TypeError(`duplicate profile registration: ${key}`);
      this.profileRegistrations.set(key, profile);
      return () => { if (this.profileRegistrations.get(key) === profile) this.profileRegistrations.delete(key); };
    }, `evaluator.registerProfile(${JSON.stringify(key)})`);
  }

  profiles(): ConfigProfile[] & ResolvedProfiles {
    const inferenceTargets = new Map<string, InferenceTargetAdapter | undefined>();
    for (const entry of this.registrations.values()) {
      if (entry.role === "solver") inferenceTargets.set(entry.name, entry.target);
    }
    // Keep executable adapters out of cloned or serialized profile metadata.
    return Object.defineProperty(structuredClone([...this.profileRegistrations.values()]), "inferenceTargets", { value: inferenceTargets });
  }

  register<R extends PluginRole, T>(
    role: R,
    name: string,
    validate: PluginConfigValidator<T>,
    factory: PluginFactory<R, T>,
    transport?: PluginConfigTransport,
    extensions?: ExperimentCommands<T, R> & { inferenceTarget?: R extends "solver" ? InferenceTargetAdapter : never },
  ): () => Promise<void> {
    if (name.trim() === "") throw new TypeError("plugin registration name must not be empty");
    const target = extensions?.inferenceTarget;
    if (target && (role !== "solver" || !/^[a-zA-Z][\w-]*$/u.test(target.loadKey) ||
        ["ssh", "tokenizer", "data", "constructor"].includes(target.loadKey)))
      throw new TypeError("Invalid inference target loadKey for " + role + " " + name);
    const key = `${role}:${name}`;

    // Service tracing replaces this.ctx with the calling plugin context. The
    // effect therefore belongs to that plugin fiber, including when apply
    // throws after this call.
    return this.ctx.effect(
      () => {
        if (this.registrations.has(key)) {
          throw new TypeError(`duplicate ${role} plugin registration: ${name}`);
        }
        const registration: Registration<R> = {
          role,
          name,
          validate: validate as PluginConfigValidator<unknown>,
          factory: factory as PluginFactory<R, unknown>,
          ...(transport === undefined ? {} : { transport }),
          ...(extensions === undefined ? {} : { commands: extensions as ExperimentCommands<unknown, PluginRole> }),
          ...(target ? { target } : {}),
        };
        this.registrations.set(key, registration);
        return () => {
          if (this.registrations.get(key) === registration) {
            this.registrations.delete(key);
          }
        };
      },
      `evaluator.register(${JSON.stringify(role)}, ${JSON.stringify(name)})`,
    );
  }

  entries(): { role: PluginRole; name: string }[] {
    return [...this.registrations.values()].map(({ role, name }) => ({ role, name }));
  }

  *experimentCommands(experiment: EffectiveConfig, command: keyof ExperimentCommands<unknown>) {
    for (const entry of this.registrations.values()) {
      if (!entry.commands?.[command]) continue;
      const selected = experiment[entry.role];
      for (const selection of Array.isArray(selected) ? selected : [selected]) {
        if (selection?.name === entry.name)
          yield { role: entry.role, name: entry.name, commands: entry.commands, config: entry.validate(selection.config) };
      }
    }
  }

  has(role: PluginRole, name: string): boolean {
    return this.registrations.has(`${role}:${name}`);
  }

  configTransport(role: string, name: string): PluginConfigTransport | undefined {
    return this.registrations.get(`${role}:${name}`)?.transport;
  }

  prepare<R extends PluginRole>(role: R, selection: Selection): PreparedPlugin<R> {
    const registration = this.registrations.get(`${role}:${selection.name}`);
    if (!registration) {
      throw new TypeError(`unknown ${role} plugin: ${selection.name}`);
    }
    let config: unknown;
    try {
      config = registration.validate(selection.config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TypeError(`invalid ${role} plugin config for ${selection.name}: ${message}`, {
        cause: error,
      });
    }
    return async runtime => (await registration.factory(config, runtime)) as RoleImplementations[R];
  }

  async create<R extends PluginRole>(
    role: R,
    selection: Selection,
    runtime: FactoryContext<R>,
  ): Promise<RoleImplementations[R]> {
    return await this.prepare(role, selection)(runtime);
  }
}

export function apply(ctx: Context): void {
  new EvaluatorRegistry(ctx);
}

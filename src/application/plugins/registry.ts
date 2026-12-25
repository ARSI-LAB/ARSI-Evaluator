import { harnesses } from "../../runtimes/shared/native-credentials.js";
import { configurationOf, type DomainDefinition } from "./domain.js";
import { Service, type Context } from "@deepseek-ai/cordis";

import type { EffectiveConfig, ModelConfig, RuntimeAuth, Selection } from "../../core/contracts/config.js";
import { parseConfigProfile, validateProtocolOptions, type ConfigProfile, type ConfigCatalog } from "../../config/profile-schema.js";
import type { PluginConfigTransport } from "../../core/contracts/config-transport.js";

import type { PluginRole, RoleImplementations, PluginConfigValidator, PluginFactory, FactoryContext, PreparedPlugin, PluginFactoryContext } from "../../core/contracts/plugin.js";
import type { StoreDecoratorFactory } from "../../core/contracts/plugin-extension.js";
import type { HarnessRuntimeOperations } from "../../core/contracts/solver-runtime.js";
import type { ExperimentCommands } from "../../core/contracts/experiment-commands.js";

import { selectedRuntimeSlot, type BoundComponent, type ComponentContract } from "../../core/contracts/component.js";

function validateContract(contract: ComponentContract<unknown>) {
  if (!contract || !/^[a-z][a-z0-9.-]*@[1-9][0-9]*$/u.test(contract.id) || typeof contract.accepts !== "function")
    throw new TypeError("Expected a versioned component contract");
}

type Contributions = {
  reporting?: import("../../core/contracts/reporter.js").ReportContributor;
  diagnostics?: import("../../core/contracts/diagnostics.js").DiagnosticContributor;
};

type Registration<R extends PluginRole = PluginRole> = Contributions & {
  role: R;
  name: string;
  validate: PluginConfigValidator<unknown>;
  factory: PluginFactory<R, unknown>;
  transport?: PluginConfigTransport;
  commands?: ExperimentCommands<unknown, PluginRole>;
  deployment?: (options: Record<string, unknown>, deployment: unknown, cleanupSeconds?: number) => unknown;
  executionLocation?: "remote";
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

  private readonly domainComponents = new Map<string, {
    contract: ComponentContract<unknown>; name: string; validate: PluginConfigValidator<unknown>;
    factory: (config: unknown, runtime: PluginFactoryContext) => unknown;
    transport?: PluginConfigTransport;
    commands?: ExperimentCommands<unknown, "component">;
    binding?: unknown;
    runtime?: HarnessRuntimeOperations;
  }>();
  private readonly protocols = new Map<string, DomainDefinition>();

  registerDomain(registration: DomainDefinition): () => Promise<void> {
    const { name } = registration;
    if (!registration.version || !registration.configuration || !registration.components) throw new TypeError("Invalid domain definition");
    if (!/^[a-z][a-z0-9-]*$/u.test(name) || typeof registration.execution.create !== "function" ||
        !registration.results.codec || typeof registration.results.codec.parse !== "function" ||
        !Number.isSafeInteger(registration.results.codec.version) || registration.results.codec.version < 1 ||
        !/^[a-z][a-z0-9.-]+$/u.test(registration.results.codec.schema)) throw new TypeError("Invalid protocol registration " + name);
    const fields = registration.configuration.benchmarkServiceFields ?? [];
    if (!Array.isArray(fields) || fields.some(key => typeof key !== "string" || !/^[a-z][A-Za-z0-9_-]*$/u.test(key)) || new Set(fields).size !== fields.length)
      throw new TypeError("Invalid or duplicate benchmark service field");
    let runtimes = 0;
    for (const [key, slot] of Object.entries(registration.components)) {
      if (!/^[a-z][a-z0-9-]*$/u.test(key) || key === "constructor") throw new TypeError("Invalid component slot " + key);
      validateContract(slot.contract);
      if (slot.runtime) runtimes++;
    }
    if (runtimes > 1) throw new TypeError("Only one component may install the execution runtime");
    return this.ctx.effect(() => {
      if (this.protocols.has(name)) throw new TypeError("Duplicate protocol registration: " + name);
      this.protocols.set(name, registration);
      return () => { if (this.protocols.get(name) === registration) this.protocols.delete(name); };
    }, "evaluator.registerDomain(" + name + ")");
  }

  protocol(name: string): DomainDefinition {
    const provider = this.protocols.get(name);
    if (!provider) throw new TypeError("Unknown evaluation protocol: " + name);
    return provider;
  }

  registerComponent<C, T, Binding = unknown>(
    contract: ComponentContract<C>, name: string, validate: PluginConfigValidator<T>,
    factory: (config: T, runtime: PluginFactoryContext) => C | Promise<C>,
    transport?: PluginConfigTransport,
    extensions?: ExperimentCommands<T, "component"> & { binding?: Binding; runtime?: HarnessRuntimeOperations },
  ): () => Promise<void> {
    validateContract(contract);
    if (!name.trim()) throw new TypeError("Component name must not be empty");
    const key = contract.id + ":" + name;
    return this.ctx.effect(() => {
      if (this.domainComponents.has(key)) throw new TypeError("Duplicate component registration: " + key);
      const entry = { name, contract, ...(extensions?.runtime && { runtime: extensions.runtime }), validate, factory: factory as (config: unknown, runtime: PluginFactoryContext) => unknown,
        ...(transport && { transport }), ...(extensions && { commands: extensions as ExperimentCommands<unknown, "component"> }),
        ...(extensions?.binding === undefined ? {} : { binding: extensions.binding }) };
      this.domainComponents.set(key, entry);
      return () => { if (this.domainComponents.get(key) === entry) this.domainComponents.delete(key); };
    }, "evaluator.registerComponent(" + key + ")");
  }

  componentRuntime(protocol: string, name: string) {
    const contract = Object.values(this.protocol(protocol).components).find(slot => slot.runtime)?.contract;
    if (!contract) throw new TypeError("No runtime component in " + protocol);
    const entry = this.domainComponents.get(contract.id + ":" + name);
    if (!entry) throw new TypeError("Unknown component " + name + " for " + contract.id);
    if (!entry.runtime) throw new TypeError(name + " does not provide runtime operations");
    return entry.runtime;
  }

  prepareDomain(config: EffectiveConfig, nativeSolver?: PluginFactoryContext["nativeSolver"]) {
    const definition = configurationOf(this.protocol(config.protocol));
    const { slots, benchmarkServiceFields } = definition;
    validateProtocolOptions(config.protocol, definition, config.protocolOptions);
    const fields = benchmarkServiceFields?.filter(key => Object.hasOwn(config.benchmark.config, key)) ?? [];
    if (JSON.stringify(fields) !== JSON.stringify(config.benchmarkServiceFields ?? []))
      throw new TypeError("Benchmark service references differ from the selected protocol");
    for (const key of Object.keys(config.components))
      if (!Object.hasOwn(slots, key)) throw new TypeError("Unknown component slot " + key + " in " + config.protocol);
    const factories = new Map<string, (runtime: PluginFactoryContext) => Promise<BoundComponent>>();
    for (const [key, slot] of Object.entries(slots)) {
      const selection = config.components[key];
      if (!selection) {
        if (slot.required !== false) throw new TypeError("Missing component " + key);
        continue;
      }
      if (slot.service === "required" && !slot.serviceOptionalFor?.includes(selection.name) && !selection.service) throw new TypeError(key + ".service is required");
      const entry = this.domainComponents.get(slot.contract.id + ":" + selection.name);
      if (!entry) throw new TypeError("Unknown " + key + " component " + selection.name + " for " + slot.contract.id);
      const validated = entry.validate(selection.config);
      factories.set(key, async runtime => {
        const { serviceName: _primary, nativeSolver: offline, ...base } = runtime;
        const binding = slot.runtime ? nativeSolver ?? offline : undefined;
        const value = await entry.factory(validated, { ...base, componentName: selection.name,
          ...(binding && { nativeSolver: binding }),
          ...(selection.service && { serviceName: selection.service }) });
        if (!slot.contract.accepts(value) || !entry.contract.accepts(value))
          throw new TypeError("Invalid component " + selection.name + " for " + slot.contract.id);
        return { contract: slot.contract.id, value };
      });
    }
    const runtimeSlot = selectedRuntimeSlot(slots, config.components);
    if (runtimeSlot !== config.runtimeSlot) throw new TypeError("Runtime slot differs from the selected protocol");
    return async (runtime: PluginFactoryContext, includeExecutor = true) => {
      const domain = new Map<string, BoundComponent>();
      for (const [name, create] of factories)
        if (includeExecutor || name !== runtimeSlot) domain.set(name, await create(runtime));
      return domain;
    };
  }

  configCatalog(): ConfigCatalog {
    const bindings = new Map<string, Map<string, unknown>>();
    for (const entry of this.domainComponents.values()) {
      const members = bindings.get(entry.contract.id) ?? new Map<string, unknown>();
      members.set(entry.name, entry.binding);
      bindings.set(entry.contract.id, members);
    }
    return {
      nativeAdapters: [...harnesses],
      deployments: new Map([...this.registrations.values()].flatMap(r => r.deployment ? [[r.name, r.deployment] as const] : [])),
      profiles: structuredClone([...this.profileRegistrations.values()]),
      protocols: new Map([...this.protocols].map(([name, domain]) => [name, configurationOf(domain)])),
      bindings,
    };
  }

  register<R extends PluginRole, T>(
    role: R,
    name: string,
    validate: PluginConfigValidator<T>,
    factory: PluginFactory<R, T>,
    transport?: PluginConfigTransport,
    extensions?: ExperimentCommands<T, R> & Contributions & { deployment?: (options: Record<string, unknown>, deployment: unknown, cleanupSeconds?: number) => unknown; executionLocation?: R extends "scheduler" ? "remote" : never },
  ): () => Promise<void> {
    if (name.trim() === "") throw new TypeError("plugin registration name must not be empty");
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
          ...(role === "scheduler" && extensions?.deployment && { deployment: extensions.deployment }),
          ...(extensions?.reporting && { reporting: extensions.reporting }),
          ...(extensions?.diagnostics && { diagnostics: extensions.diagnostics }),
          ...(extensions?.executionLocation ? { executionLocation: extensions.executionLocation } : {}),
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

  benchmarkReport(name: string) {
    return this.registrations.get("benchmark:" + name)?.reporting;
  }

  diagnosticRequirements(config: EffectiveConfig) {
    const contributors = [this.protocol(config.protocol).diagnostics];
    for (const item of this.registrations.values()) {
      if (!item.diagnostics) continue;
      const selection = config[item.role];
      if ((Array.isArray(selection) ? selection : [selection]).some(s => s?.name === item.name))
        contributors.push(item.diagnostics);
    }
    return contributors.flatMap(c => c ? [c.requirements(structuredClone(config))] : []);
  }

  entries(): { role: string; name: string }[] {
    return [...[...this.registrations.values()].map(({ role, name }) => ({ role, name })),
      ...[...this.protocols.keys()].map(name => ({ role: "protocol", name })),
      ...[...this.domainComponents.values()].map(entry => ({ role: entry.contract.id, name: entry.name }))];
  }

  *experimentCommands(experiment: EffectiveConfig, command: keyof ExperimentCommands<unknown>) {
    for (const entry of this.registrations.values()) {
      if (!entry.commands?.[command]) continue;
      const selected = experiment[entry.role];
      for (const selection of Array.isArray(selected) ? selected : [selected]) {
        if (selection?.name === entry.name)
          yield { reporting: entry.role === "metrics" || entry.role === "reporter", role: entry.role, name: entry.name, commands: entry.commands, config: entry.validate(selection.config) };
      }
    }
    for (const [role, slot] of Object.entries(this.protocol(experiment.protocol).components)) {
      const selected = experiment.components[role];
      if (!selected) continue;
      const entry = this.domainComponents.get(slot.contract.id + ":" + selected.name);
      if (entry?.commands?.[command]) yield { reporting: false as const, role, name: entry.name, commands: entry.commands, config: entry.validate(selected.config) };
    }
  }

  executionLocation(scheduler: string): "remote" | undefined {
    return this.registrations.get("scheduler:" + scheduler)?.executionLocation;
  }

  has(role: PluginRole, name: string): boolean {
    return this.registrations.has(`${role}:${name}`);
  }

  configTransport(role: string, name: string): PluginConfigTransport | undefined {
    if (role === "protocol") {
      const definition = configurationOf(this.protocol(name));
      return { validate: options => validateProtocolOptions(name, definition, options) };
    }
    const [kind, protocol, slot] = role.split("/");
    if (kind === "component" && protocol && slot) {
      const contract = this.protocol(protocol).components[slot]?.contract;
      if (!contract) throw new TypeError("Unknown transport slot " + role);
      return this.domainComponents.get(contract.id + ":" + name)?.transport;
    }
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

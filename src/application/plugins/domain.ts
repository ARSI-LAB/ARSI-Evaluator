import type { ProtocolConfiguration } from "../../config/profile-schema.js";
import type { EffectiveConfig } from "../../core/contracts/config.js";
import type { EvaluationProtocol, ResultCodec, UnitSource } from "../../core/contracts/protocol.js";

export interface DomainDefinition {
  reporting?: import("../../core/contracts/reporter.js").ReportContributor;
  diagnostics?: import("../../core/contracts/diagnostics.js").DiagnosticContributor;
  name: string;
  version: string;
  components: ProtocolConfiguration["slots"];
  configuration: Omit<ProtocolConfiguration, "slots">;
  execution: { create(config: EffectiveConfig, source: UnitSource): EvaluationProtocol };
  results: { codec: ResultCodec };
}

export function configurationOf(domain: DomainDefinition): ProtocolConfiguration {
  return { ...domain.configuration, slots: domain.components };
}

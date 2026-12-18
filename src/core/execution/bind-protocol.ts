import type { EffectiveConfig } from "../contracts/config.js";
import type { Protocol, ProtocolIdentity, UnitSource } from "../contracts/protocol.js";
import { fingerprintConfig } from "../results/run-manifest.js";
import { validateResources } from "./resource-pool.js";

export function assertProtocolIdentity(id: ProtocolIdentity): void {
  if (!id || typeof id.name !== "string" || !/^[a-z][a-z0-9-]*$/u.test(id.name) ||
    typeof id.version !== "string" || !id.version.trim() || typeof id.subject !== "string" || !id.subject.trim() ||
    typeof id.resultSchema !== "string" || !/^[a-z][a-z0-9.-]+$/u.test(id.resultSchema) ||
    ![id.resultVersion, id.layoutVersion].every(n => Number.isSafeInteger(n) && n > 0) ||
    id.resourceDigest !== undefined && (typeof id.resourceDigest !== "string" || !/^[a-f0-9]{64}$/u.test(id.resourceDigest)) ||
    !["resume", "single-run"].includes(id.recovery) ||
    id.binaryAssessment !== undefined && typeof id.binaryAssessment !== "boolean" ||
    id.liveTrajectory !== undefined && !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\.json$/iu.test(id.liveTrajectory) ||
    typeof id.root !== "string" || !/^[a-z][a-z0-9_-]{0,62}$/u.test(id.root) ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|control|reports?|logs|points|metrics)$/u.test(id.root))
    throw new TypeError("Invalid protocol identity or unsafe evidence root");
}

export function bindProtocol(protocol: Protocol, source: UnitSource, config: EffectiveConfig): ProtocolIdentity {
  if ([protocol.parseTask, protocol.execute, protocol.codec?.parse, protocol.assess, protocol.subject, protocol.recovery]
    .some(fn => typeof fn !== "function")) throw new TypeError("Protocol requires an executor and task/result codecs");
  if (protocol.outputs) {
    const { execution, validation, products } = protocol.outputs;
    const directories = [execution, validation, products];
    if (directories.some(name => typeof name !== "string" || !/^[a-z0-9_-]{1,80}$/iu.test(name) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(name)) ||
      new Set(directories.map(name => name.toLowerCase())).size !== directories.length)
      throw new TypeError("Unsafe or overlapping protocol output directories");
  }
  const retry = protocol.networkRetry;
  if (retry && (!Number.isSafeInteger(retry.maxRetries) || retry.maxRetries < 1 || typeof retry.eligible !== "function" ||
      (retry.message !== undefined && typeof retry.message !== "string"))) throw new TypeError("Invalid protocol retry policy");
  const input = structuredClone(config);
  protocol.validate?.(input, source);
  const declarations = protocol.resources ?? [];
  validateResources(declarations);
  const stateful = declarations.some(d => d.state === "stateful");
  const identity: ProtocolIdentity = {
    name: config.protocol, version: protocol.version, resultSchema: protocol.codec.schema,
    resultVersion: protocol.codec.version, layoutVersion: protocol.layoutVersion, root: protocol.root,
    ...(protocol.binaryAssessment !== undefined && { binaryAssessment: protocol.binaryAssessment }),
    ...(protocol.liveTrajectory && { liveTrajectory: protocol.liveTrajectory }),
    ...(declarations.length && { resourceDigest: fingerprintConfig([...declarations]) }),
    subject: protocol.subject(input), recovery: stateful ? "single-run" : protocol.recovery(input),
  };
  assertProtocolIdentity(identity);
  return Object.freeze(identity);
}

import type { AttemptRecord, ResultSnapshot } from "../contracts/result.js";
import type { ProtocolIdentity, ResultCodec } from "../contracts/protocol.js";
import { assertJsonValue } from "../validation/input.js";
import { assertAttemptRecord } from "./record-validation.js";
import { canonicalJson, hasRunFormat } from "./run-manifest.js";
import type { JsonValue } from "../contracts/task.js";

/** Unrelated payloads are absent. A matching schema at a different version must never be decoded. */
export function readDomainResult<R extends JsonValue>(record: AttemptRecord | null | undefined, codec: ResultCodec<R>): R | undefined {
  const result = record?.result;
  if (!result || result.schema !== codec.schema) return undefined;
  if (result.version !== codec.version) throw new TypeError("Unsupported domain result version for " + result.schema);
  return codec.parse(result.payload);
}

export function assertCodec(codec: ResultCodec, identity: ProtocolIdentity): void {
  if (!codec || typeof codec.parse !== "function" ||
      codec.schema !== identity.resultSchema || codec.version !== identity.resultVersion)
    throw new TypeError("Result codec does not match the locked protocol");
}

/** Decoding is validation, never a migration or a second scoring pass. */
export function validateDomainRecord(record: AttemptRecord, identity: ProtocolIdentity, codec: ResultCodec): void {
  assertAttemptRecord(record, identity);
  assertCodec(codec, identity);
  if (!record.result) return;
  const value = codec.parse(structuredClone(record.result.payload));
  assertJsonValue(value, "decoded result");
  if (canonicalJson(value) !== canonicalJson(record.result.payload)) throw new TypeError("Noncanonical domain result");
  codec.validateAssessment?.(value, structuredClone(record.assessment), structuredClone(record));
}

export function validateSnapshot(snapshot: ResultSnapshot, codec: ResultCodec): void {
  if (!hasRunFormat(snapshot.run)) throw new TypeError("Unsupported run format");
  assertCodec(codec, snapshot.run.protocol);
  for (const attempt of snapshot.attemptHistory ?? [])
    if (attempt.record) validateDomainRecord(attempt.record, snapshot.run.protocol, codec);
  for (const record of snapshot.records) validateDomainRecord(record, snapshot.run.protocol, codec);
}

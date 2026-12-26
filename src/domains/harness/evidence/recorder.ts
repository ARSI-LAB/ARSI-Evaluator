import type { ProtocolContext } from "../../../core/contracts/protocol.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import type { HarnessBenchmark } from "../contracts/benchmark.js";
import type { HarnessDisclosure, HarnessObservations, HarnessPreview, HarnessStage, PublicInputEvidence, ResourceKind } from "../contracts/observations.js";
import type { PublicTask } from "../contracts/task.js";
import { clip, digest, fieldName, localId, publicPrompt, publicText, record, sha256 } from "./safety.js";
import { runtimeEvent } from "./validation.js";

const groups = new Map<string, ResourceKind>([
  ["skills", "skill"], ["mcpServers", "mcp"], ["plugins", "plugin"], ["instructions", "instruction"],
  ["extensions", "extension"], ["subagents", "subagent"], ["tools", "tool"],
]);

function publicInput(input: PublicTask, benchmarkStep: string | null, policy: HarnessDisclosure,
  redact: (value: string) => string, resultPrompt: boolean): PublicInputEvidence {
  const item: PublicInputEvidence = { benchmarkStep };
  const constraints: Record<string, string | number | boolean> = {};
  let constraintsUnchanged = true;
  if (record(input.payload) && Array.isArray(policy.constraints)) {
    for (const key of [...new Set(policy.constraints.slice(0, 32))].sort()) {
      if (!fieldName(key) || !Object.hasOwn(input.payload, key)) continue;
      const value = input.payload[key];
      if (typeof value === "string" && value.length <= 1024) {
        constraints[key] = publicText(redact(value));
        if (constraints[key] !== value) constraintsUnchanged = false;
      } else if (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) constraints[key] = value;
      else item.truncated = true;
    }
    if (policy.constraints.length > 32) item.truncated = true;
    if (Object.keys(constraints).length) item.constraints = constraints;
  }
  if (policy.attachments === true && input.attachments) {
    item.attachments = input.attachments.slice(0, 128).map(file => {
      if (!digest(file.sha256)) throw new TypeError("Invalid attachment digest");
      const name = file.path.split("/").at(-1);
      return { kind: file.kind, sha256: file.sha256, ...(localId(name) && { name }) };
    });
    if (input.attachments.length > 128) item.truncated = true;
  }
  if (policy.prompt === true) {
    item.promptDigest = sha256(input.prompt);
    // The reader will recheck the text against the digest before following a checkpoint reference.
    const safe = publicPrompt(redact(input.prompt.slice(0, 65536)));
    item.promptSource = resultPrompt && safe === input.prompt && Buffer.byteLength(safe) <= 32768 ? "result" : "snapshot";
    if (item.promptSource === "snapshot") {
      item.prompt = clip(safe, 32 * 1024);
      if (safe !== input.prompt.slice(0, 65536)) item.redacted = true;
      if (input.prompt.length > 65536 || item.prompt !== safe) item.truncated = true;
    }
    // Use ordered, approved values only. The input digest is independent of display clipping.
    // Distinct input values can have the same redacted display text.
    if (constraintsUnchanged && (!input.attachments?.length || policy.attachments === true && input.attachments.length <= 128)
      && (input.payload === undefined || record(input.payload) && Object.keys(constraints).length === Object.keys(input.payload).length)) {
      item.digest = sha256(JSON.stringify([1, input.id, benchmarkStep, item.promptDigest, constraints,
        input.attachments?.map(file => [file.path, file.sha256, file.kind, file.kind === "pdf" ? file.mode : file.mediaType,
          file.kind === "pdf" && file.mode === "pages" ? [file.pages, file.dpi, file.rendererVersion] : null]) ?? []]));
    }
  }
  return item;
}

/** Bounded data only. Neither a malformed adapter event nor a full buffer can fail a solve. */
export class HarnessRecorder {
  private readonly value: HarnessObservations;
  private readonly policy: HarnessDisclosure;
  private inputBytes = 0;
  private eventBytes = 0;
  private closed = false;
  private sequence = 0;
  private previewBytes = 0;
  private previewed: { step: string | null; digest: string | undefined } | undefined;
  private readonly servers = new Map<string, "task" | "user" | "unknown">();

  constructor(private readonly host: ProtocolContext, benchmark: HarnessBenchmark) {
    this.value = { schemaVersion: 1, key: { ...host.identity }, inputs: [], events: [],
      dropped: { inputs: 0, events: 0, steps: [] } };
    this.policy = {};
    try {
      this.policy = benchmark.publicEvidence ?? {};
      if (localId(this.policy.scoringId)) this.value.scoringId = this.policy.scoringId;
      if (this.policy.verification === "checks" || this.policy.verification === "harbor")
        this.value.verification = this.policy.verification;
      host.evidence.diagnostic?.("harness-observations", () => this.snapshot());
      for (const [key, state] of Object.entries(host.referenceOrigins ?? {})) {
        if (!key.startsWith("solver.activation.")) continue;
        const [role, name] = key.slice("solver.activation.".length).split("/");
        const type = groups.get(role ?? "");
        if (!type || !name || (state !== "enabled" && state !== "disabled")) continue;
        const base = { kind: "resource", source: "activation", scope: "user", type, name };
        this.event(null, { ...base, fact: "configured", status: "yes" });
        this.event(null, { ...base, fact: "enabled", status: state === "enabled" ? "yes" : "no" });
      }
    } catch { this.drop(null, "events"); }
  }

  private drop(step: string | null, group: "events" | "inputs", n = 1): void {
    const dropped = this.value.dropped;
    dropped[group] = Math.min(Number.MAX_SAFE_INTEGER, dropped[group] + n);
    if (dropped.steps.length < 64 && (step === null || localId(step)) && !dropped.steps.includes(step)) dropped.steps.push(step);
    if (this.host.observeEvidence && dropped[group] === n)
      this.publish({ kind: "coverage", inputs: dropped.inputs, events: dropped.events, sequence: ++this.sequence });
  }

  private publish(change: HarnessPreview): void {
    if (this.closed || change.sequence > 2048) return;
    try { this.host.observeEvidence?.("harness-observations", change); }
    catch { /* Failed previews never affect durable evidence or solver execution. */ }
  }

  stage(stage: HarnessStage, benchmarkStep: string | null): void {
    if (this.host.observeEvidence && (benchmarkStep === null || localId(benchmarkStep)))
      this.publish({ kind: "stage", stage, at: Date.now(), benchmarkStep, sequence: ++this.sequence });
  }

  prepare(input: PublicTask, step: string | null): void {
    if (!this.host.observeEvidence || this.closed || step !== null && !localId(step)) return;
    this.stage("preparing", step);
    try {
      const item = publicInput(input, step, this.policy, this.host.redactText, false);
      const bytes = Buffer.byteLength(JSON.stringify(item));
      if (this.previewBytes + bytes > 112 * 1024) return;
      this.previewBytes += bytes;
      this.previewed = { step, digest: item.promptDigest };
      this.publish({ kind: "input", input: item, sequence: ++this.sequence });
    } catch { /* The handoff and its bounded artifact are collected independently. */ }
  }

  handoff(input: PublicTask, step: string | null, taskServers: PublicTask["mcpServers"], checkpoint: boolean): void {
    if (this.closed) return;
    try {
      if (step !== null && !localId(step) || this.value.inputs.length >= 128 || this.inputBytes >= 112 * 1024)
        return this.drop(step, "inputs");
      const item = publicInput(input, step, this.policy, this.host.redactText, checkpoint && step === null);
      this.inputBytes += Buffer.byteLength(JSON.stringify(item));
      if (this.inputBytes > 112 * 1024) return this.drop(step, "inputs");
      this.value.inputs.push(item);
      if (this.host.observeEvidence && (this.previewed?.step !== step || this.previewed.digest !== item.promptDigest))
        this.prepare(input, step);
      const injected = new Set(taskServers?.map(server => server.name));
      for (const { name } of input.mcpServers ?? []) {
        const task = injected.has(name);
        const id = JSON.stringify([step, name]);
        if (this.servers.size < 256) this.servers.set(id, this.servers.has(id) ? "unknown" : task ? "task" : "user");
        this.event(step, { kind: "resource", type: "mcp", name, source: task ? "benchmark" : "configuration",
          scope: task ? "task" : "user", fact: "configured", status: "yes" });
      }
    } catch { this.drop(step, "inputs"); }
  }

  observer(step: string | null): (event: JsonValue) => void {
    return event => this.event(step, event);
  }

  private event(step: string | null, event: JsonValue): void {
    if (this.closed) return;
    try {
      if (step !== null && !localId(step) || this.value.events.length >= 512 || this.eventBytes >= 104 * 1024
        || !runtimeEvent(event)) return this.drop(step, "events");
      if (event.kind === "dropped") return this.drop(step, "events", event.count);
      const item = { ...structuredClone(event), benchmarkStep: step };
      if (item.kind === "resource" && item.type === "mcp" && item.source === "pi" && item.scope === "unknown")
        item.scope = this.servers.get(JSON.stringify([step, item.name])) ?? "unknown";
      this.eventBytes += Buffer.byteLength(JSON.stringify(item));
      if (this.eventBytes > 104 * 1024) return this.drop(step, "events");
      this.value.events.push(item);
      if (this.host.observeEvidence) this.publish({ kind: "event", event: item, sequence: ++this.sequence });
    } catch { this.drop(step, "events"); }
  }

  snapshot(): HarnessObservations | null {
    this.closed = true;
    const { inputs, events, dropped, verification } = this.value;
    const disclosed = inputs.some(item => item.benchmarkStep !== null || Object.keys(item).length > 1);
    return disclosed || events.length || dropped.events || dropped.inputs || verification ? this.value : null;
  }
}

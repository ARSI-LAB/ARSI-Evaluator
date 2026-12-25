import { dirname, basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentSessionEvent, ResourceLoader } from "@earendil-works/pi-coding-agent";
import type { CompactionEvidence, ResourceEvent, ResourceScope, RuntimeObservation } from "../../domains/harness/contracts/observations.js";
import { skillSlot } from "../shared/resource-observations.js";
import type { RunnerInput } from "./protocol.js";

type Identity = Pick<ResourceEvent, "name" | "scope" | "type" | "instance">;
type Send = (event: RuntimeObservation) => void;

function inside(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

/** Observe data already resolved by the SDK. No additional discovery, realpath or file reads. */
export class PiObservations {
  private readonly skills = new Map<string, Identity | null>();
  private readonly calls = new Map<string, Identity>();
  private readonly servers = new Map<string, ResourceScope>();
  private readonly registered = new Map<string, Identity | null>();
  private dropped = 0;
  private retained = 0;
  private initialized = false;
  private turn = 0;
  private compacting: { trigger: CompactionEvidence["trigger"]; startedAt: number; start: number; calls: number } | undefined;
  private afterCompaction = false;
  constructor(private readonly input: RunnerInput, private readonly send: Send) {}

  private emit(event: RuntimeObservation): void {
    if (this.retained >= 384 || ("name" in event && event.name.length > 160) || (event.callId?.length ?? 0) > 160) {
      this.dropped++;
      return;
    }
    try {
      this.send(event);
      this.retained++;
    } catch { this.dropped++; }
  }

  inventory(loader: ResourceLoader, files: string[]): void {
    try {
      const root = this.input.piResourcesDir ?? this.input.piConfigDir;
      for (const { name } of this.input.input.mcpServers ?? []) this.servers.set(name, "unknown");
      for (const name of files) this.servers.set(name, "user");
      const directories = this.input.input.skillsDirectories ?? [];
      const seen = new Map<string, number>();
      for (const skill of loader.getSkills().skills) {
        if (this.skills.size >= 256) { this.dropped++; continue; }
        const file = resolve(this.input.workdir, skill.filePath);
        const scope = root && inside(resolve(root, "extensions"), file) ? "plugin"
          : root && inside(resolve(root, "skills"), file) ? "user"
          : directories.some(dir => inside(resolve(this.input.workdir, dir), file)) ? "task"
          : inside(this.input.workdir, file) ? "workspace" : "unknown";
        const name = skill.name;
        const key = scope + "/" + name;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        const slot = root && (scope === "user" || scope === "plugin")
          ? skillSlot(relative(root, file).split(sep).join("/"), name) : undefined;
        const instance = slot ?? (n > 1 ? String(n) : undefined);
        const identity: Identity = { type: "skill", name, scope, ...(instance && { instance }) };
        this.skills.set(file, this.skills.has(file) ? null : identity);
        this.emit({ kind: "resource", source: "pi", ...identity, fact: "discovered", status: "yes" });
      }
      if (root) {
        for (const extension of loader.getExtensions().extensions) {
          const path = extension.resolvedPath;
          const extensions = resolve(root, "extensions");
          if (!path || !inside(extensions, path)) continue;
          const name = relative(extensions, path).split(sep)[0] || basename(dirname(path));
          const identity: Identity = { name, scope: "user", type: "extension" };
          this.emit({ kind: "resource", source: "pi", ...identity, fact: "loaded", status: "yes" });
          for (const tool of extension.tools.keys()) {
            if (this.registered.size < 256) this.registered.set(tool, this.registered.has(tool) ? null : identity);
            else this.dropped++;
          }
        }
      }
    } catch { this.dropped++; }
  }

  active(tools: () => string[]): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const names = new Set(tools());
      for (const [name] of this.registered) if (!names.has(name)) this.registered.delete(name);
      const available = new Map<string, Identity>();
      for (const tool of names) {
        if (tool.startsWith("mcp__") && this.registered.size < 256) {
          const candidates = [...this.servers.keys()].filter(name => tool.startsWith("mcp__" + name + "__"));
          const name = candidates.length === 1 ? candidates[0] : undefined;
          if (name) this.registered.set(tool, this.registered.has(tool) ? null :
            { type: "mcp", name, scope: this.servers.get(name) ?? "unknown" });
        }
        const target = this.registered.get(tool);
        if (target) available.set(JSON.stringify(target), target);
      }
      for (const item of available.values()) this.emit({ kind: "resource", ...item, source: "pi", fact: "available", status: "yes" });
    } catch { this.dropped++; }
  }

  /** Summarization consumes stream.result() directly, without normal assistant events. */
  summaryCall(): boolean {
    if (!this.compacting) return false;
    this.compacting.calls++;
    return true;
  }

  private endCompaction(event?: Extract<AgentSessionEvent, { type: "compaction_end" }>): void {
    const active = this.compacting;
    this.compacting = undefined;
    const trigger = event?.reason ?? active?.trigger;
    if (!trigger) return;
    const result = event?.result;
    const usage = result?.usage;
    const status = !event ? "interrupted" : event.aborted ? "cancelled" : result ? "completed" : "error";
    const compaction: CompactionEvidence = {
      trigger, status,
      ...(active && { startedAt: active.startedAt, calls: active.calls,
        durationMs: Math.round((performance.now() - active.start) * 1000) / 1000 }),
      ...(result && { tokensBefore: result.tokensBefore }),
      ...(result?.estimatedTokensAfter !== undefined && { estimatedTokensAfter: result.estimatedTokensAfter }),
      ...(usage && usage.totalTokens > 0 && { usage: { source: "session",
        inputTokens: usage.input + usage.cacheRead + usage.cacheWrite, outputTokens: usage.output,
        cachedTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite } }),
    };
    this.afterCompaction = status === "completed";
    this.emit({ kind: "context", source: "pi", fact: "compaction", turn: this.turn, compaction });
  }

  accept(event: AgentSessionEvent): void {
    try {
      if (event.type === "message_end" && event.message.role === "assistant") {
        const { stopReason: reason, usage } = event.message;
        this.emit({ kind: "context", source: "pi", fact: reason === "length" ? "generation_truncated" : "stop",
          turn: ++this.turn, reason, ...(this.afterCompaction && usage?.totalTokens > 0 &&
            { inputAfterCompaction: usage.input + usage.cacheRead + usage.cacheWrite }) });
        this.afterCompaction = false;
      } else if (event.type === "compaction_start") {
        if (this.compacting) this.endCompaction();
        this.compacting = { trigger: event.reason, startedAt: Date.now(), start: performance.now(), calls: 0 };
      } else if (event.type === "compaction_end") {
        this.endCompaction(event);
      } else if (event.type === "tool_execution_start") {
        const callId = event.toolCallId;
        const path: unknown = event.toolName === "read" ? event.args?.path : undefined;
        const target = this.registered.has(event.toolName) ? this.registered.get(event.toolName)
          : (typeof path === "string" && path.length < 4096
          ? this.skills.get(resolve(this.input.workdir, path)) : undefined);
        if (!target) return;
        if (this.calls.size >= 256 || this.calls.has(callId)) { this.calls.delete(callId); this.dropped++; return; }
        this.calls.set(callId, target);
        if (target.type !== "skill") this.emit({ kind: "resource", ...target, source: "pi", fact: "invoked",
          callId, status: "yes", turn: this.turn });
      } else if (event.type === "tool_execution_end") {
        const callId = event.toolCallId;
        const target = this.calls.get(callId);
        this.calls.delete(callId);
        if (target) this.emit({ kind: "resource", ...target, source: "pi", callId, turn: this.turn,
          fact: target.type === "skill" ? "read" : "finished", status: event.isError ? "error" : "yes",
          ...(event.isError && { error: target.type === "skill" ? "read" : "call" }) });
        if (event.result?.details?.truncation?.truncated === true)
          this.emit({ kind: "context", source: "pi", fact: "tool_truncated", callId, turn: this.turn });
      }
    } catch { this.dropped++; }
  }

  finish(): void {
    try {
      if (this.compacting) this.endCompaction();
      if (this.dropped) this.send({ kind: "dropped", source: "pi", count: this.dropped });
    } catch { /* A blocked optional sink must not replace the terminal message. */ }
  }
}

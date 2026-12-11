import type { TrajectoryWriter } from "../../core/artifacts/trajectory.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { redactEvidence } from "../../core/errors/diagnostics.js";

type Fields = Record<string, JsonValue>;

function isRecord(value: JsonValue | undefined): value is Fields {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
}

export function liveTrajectoryEvent(value: JsonValue, secret: string): { type: string; at: string; data: Fields } {
  if (!isRecord(value) || typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)) ||
      !isRecord(value.data) || typeof value.event !== "string" ||
      !["status", "system_prompt", "message", "tool_call", "tool_result"].includes(value.event)) {
    throw new TypeError("Invalid live harness trajectory event");
  }
  if ((value.event === "tool_call" || value.event === "tool_result") &&
      (typeof value.data.callId !== "string" || value.data.callId === "")) {
    throw new TypeError("Live harness tool event is missing its call ID");
  }
  const data = redactEvidence(value.data, [secret]);
  if (!isRecord(data)) throw new TypeError("Invalid live harness trajectory data");
  return { type: value.event, at: value.at, data };
}

export function appendLiveTrajectory(writer: TrajectoryWriter, event: ReturnType<typeof liveTrajectoryEvent>): Promise<void> {
  return writer.appendAt(event.type === "system_prompt" ? "event" : event.type,
    event.type === "system_prompt" ? { type: event.type, ...event.data } : event.data, event.at);
}

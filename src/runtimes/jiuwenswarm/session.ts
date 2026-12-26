import type { FileHandle } from "node:fs/promises";
import type { JsonValue } from "../../core/contracts/task.js";

interface Stdout {
  text: string;
  configurationLine: string;
  problem?: "oversize" | "encoding";
}

/** Retain stdout only until the first machine record rules out a legacy JSON envelope. */
export async function readStdout(
  source: AsyncIterable<Uint8Array>,
  maximum: number,
  accept: (line: string) => Promise<boolean>,
): Promise<Stdout> {
  const output: Stdout = { text: "", configurationLine: "" };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let bytes = 0;
  let legacyBytes = 0;
  const decode = (part?: Uint8Array) => {
    try { pending += decoder.decode(part, { stream: part !== undefined }); }
    catch { output.problem = "encoding"; }
  };
  const finish = async (newline: boolean) => {
    decode();
    if (output.problem) return;
    if (bytes > maximum && !(newline && pending.endsWith("\r"))) {
      output.problem = "oversize";
      return;
    }
    if (pending.trim()) output.configurationLine = pending.startsWith('{"evaluatorConfigurationError":') ? pending : "";
    if (await accept(pending)) {
      output.text = "";
    } else {
      legacyBytes += bytes + Number(newline);
      if (legacyBytes > maximum) output.problem = "oversize";
      else output.text += pending + (newline ? "\n" : "");
    }
    pending = "";
    bytes = 0;
  };
  // Count bytes before decoding and allow a split CRLF delimiter. Drain the
  // rest of a broken stream so the child can finish and report usage on stderr.
  for await (const chunk of source) {
    let start = 0;
    while (!output.problem && start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf === -1 ? chunk.length : lf;
      bytes += end - start;
      if (bytes > maximum + 1) {
        output.problem = "oversize";
        break;
      }
      decode(chunk.subarray(start, end));
      if (lf !== -1) await finish(true);
      start = end + 1;
    }
  }
  if (bytes && !output.problem) await finish(false);
  return output;
}

/** Stream the first session.jsonl record without constructing a single large
 * JSON string. Keep a bounded copy for clients that read inline ATIF events. */
export function machineSession(file: FileHandle, inlineLimit: number) {
  let count = 0;
  let batch = '{"events":[';
  let bytes = Buffer.byteLength(batch);
  let inline: JsonValue[] | undefined = [];
  return {
    async append(event: JsonValue): Promise<void> {
      const entry = JSON.stringify(event);
      bytes += Buffer.byteLength(entry) + (count ? 1 : 0);
      if (bytes > inlineLimit) inline = undefined;
      inline?.push(event);
      if (count > 0) batch += ",";
      batch += entry;
      count++;
      if (batch.length >= 1024 * 1024) {
        await file.appendFile(batch, "utf8");
        batch = "";
      }
    },
    async finish(ok: boolean, result?: JsonValue): Promise<JsonValue> {
      const terminal = { ok, ...(result !== undefined && { result }) };
      const suffix = "]," + JSON.stringify(terminal).slice(1);
      await file.appendFile(batch + suffix + "\n", "utf8");
      if (inline && bytes + Buffer.byteLength(suffix) <= inlineLimit) return { ...terminal, events: inline };
      return { ...terminal, events_file: "session.jsonl", event_count: count };
    },
  };
}

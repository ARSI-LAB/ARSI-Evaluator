import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { identityDigest } from "../../core/resources/recovery.js";
import type { RecoveryRecord } from "../../core/contracts/resources.js";

export function processIdentity(pid: number): string | undefined {
  if (process.platform !== "linux") return;
  try {
    const raw = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    // A detached child is both group and session leader. Include boot ID to reject PID reuse after reboot.
    if (Number(fields[2]) !== pid || Number(fields[3]) !== pid || !fields[19]) return "unknown";
    return identityDigest([readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), pid, fields[19]].join("/"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export async function recoverProcess(record: RecoveryRecord, signal: AbortSignal) {
  const pid = Number(record.operationId);
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid < 2 || record.ownership !== "owned") return "unknown";
  for (const action of ["SIGTERM", "SIGKILL"] as const) {
    signal.throwIfAborted();
    const live = processIdentity(pid);
    if (live && live !== record.targetDigest) return "unknown";
    try {
      if (live) process.kill(-pid, action);
      else process.kill(-pid, 0); // A group without its original leader cannot be reclaimed by number.
      for (let i = 0; i < 20; i++) {
        await delay(50, undefined, { signal });
        process.kill(-pid, 0);
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return "confirmed";
      throw error;
    }
  }
  return "unknown";
}

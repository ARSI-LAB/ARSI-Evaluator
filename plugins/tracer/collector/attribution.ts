/** Compare the recorded run summaries. A changed setting alone cannot establish causation. */
import { isDeepStrictEqual } from "node:util";
import { type Lang, msg } from "./i18n.js";

type Obj = Record<string, unknown>;

export function configSummary(run: Obj | null): Obj | null {
  let value = run?.config;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : null;
}

function domain(key: string, protocol: unknown): string {
  switch (key) {
    case "protocol": return "protocol";
    case "executor": return protocol === "harness" ? "harness" : protocol === "infer-engine" ? "driver" : "executor";
    case "prompt_hash": case "tools": return "harness";
    case "model": case "provider": case "api": case "reasoningEffort": return "model";
    case "infra": case "hardware": case "environment": case "scheduler": return "infra";
    case "benchmark": case "evaluation": case "run": return "benchmark";
    default: return "other";
  }
}

export function attribution(run: Obj | null, parent: Obj | null, lang: Lang) {
  const current = configSummary(run);
  const previous = configSummary(parent);
  const keys: string[] = [];
  const unchanged: string[] = [];
  const describe = (changed: string, note: string, blockedBy?: "protocol_changed" | "benchmark_changed") =>
    ({ changed, keys, unchanged, note, ...(blockedBy && { blocked_by: blockedBy }) });
  const hasSummaries = current && previous && Object.keys(current).length > 0 && Object.keys(previous).length > 0;
  if (hasSummaries) {
    for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
      if (isDeepStrictEqual(previous[key], current[key])) unchanged.push(key);
      else keys.push(key);
    }
  }
  if (!hasSummaries || !keys.length) {
    // The Collector stores the opaque run fingerprint separately from its summary.
    const a = run?.fingerprint;
    const b = parent?.fingerprint;
    if (typeof a === "string" && a && typeof b === "string" && b) {
      if (a !== b) return describe("hash", msg(lang,
        "Configuration fingerprints differ. The summaries do not locate the change.",
        "配置指纹不同，现有摘要无法定位具体变化。"));
      if (hasSummaries) return describe("none", msg(lang,
        "The recorded settings and configuration fingerprints match.", "两轮记录的配置摘要和指纹一致。"));
    }
    return describe("unknown", msg(lang,
      "There is too little information to confirm whether the configurations match.", "配置信息不足，无法确认两轮是否一致。"));
  }

  const domains = new Set(keys.map(key => domain(key, current.protocol)));
  const [first] = domains;
  const changed = domains.size === 1 && first ? first : "mixed";
  const fields = keys.join(lang === "zh" ? "、" : ", ");
  if (keys.includes("protocol")) return describe(changed, msg(lang,
    "The evaluation protocol changed. The two runs cannot be compared directly.",
    "评测协议发生变化，两轮结果无法直接比较。"), "protocol_changed");
  if (keys.includes("evaluation")) {
    const settings = (value: unknown): Obj =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
    const a = settings(previous.evaluation), b = settings(current.evaluation);
    const display = (value: unknown) => value ?? msg(lang, "default", "默认");
    const changes = [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter(key => !isDeepStrictEqual(a[key], b[key]))
      .map(key => `evaluation.${key} ${display(a[key])} → ${display(b[key])}`).join(", ");
    return describe(changed, msg(lang,
      `Evaluation settings changed (${changes}). The budget or scoring policy may explain the difference.`,
      `评测设置发生变化（${changes}）。结果差异可能来自时间预算或判分规则。`), "benchmark_changed");
  }
  if (domains.has("benchmark")) return describe(changed, msg(lang,
    "The benchmark or task scope changed. The two runs cannot be compared directly.",
    "评测集或任务范围发生变化，两轮结果无法直接比较。"), "benchmark_changed");

  if (keys.includes("executor")) {
    const name = current.protocol === "harness" ? "Harness" : current.protocol === "infer-engine"
      ? msg(lang, "Inference driver", "推理负载执行组件") : msg(lang, "Executor", "执行组件");
    const component = (value: unknown) => typeof value === "string" ? value : msg(lang, "unset", "未设置");
    const before = component(previous.executor);
    const after = component(current.executor);
    const note = msg(lang, `${name} changed from ${before} to ${after}.`, `${name} 从 ${before} 切换为 ${after}。`);
    if (keys.length === 1) return describe(changed, note);
    return describe(changed, note + msg(lang,
      ` Multiple settings changed (${fields}). Their effects cannot be separated.`,
      `多项设置同时变化（${fields}），无法单独判断各自的影响。`));
  }
  return describe(changed, msg(lang, `Changed settings include ${fields}.`, `发生变化的配置项包括 ${fields}。`));
}

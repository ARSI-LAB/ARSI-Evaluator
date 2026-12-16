import type { JsonValue } from "../../../core/contracts/task.js";
import { expectRecord } from "../../../core/validation/input.js";
import { escaped } from "../../../plugins/reporters/fields.js";

function fields(value: unknown): Record<string, unknown> {
  return value == null ? {} : expectRecord(value, "recommendation report fields");
}

function number(value: unknown, digits = 3): string {
  return typeof value === "number" ? value.toFixed(digits) : "—";
}

function table(headers: string[], rows: unknown[][]): string[] {
  const line = (cells: unknown[]) => "| " + cells.map(cell => escaped(String(cell ?? "—"))).join(" | ") + " |";
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line), ""];
}

export function renderRecommendationTable(value: JsonValue | undefined): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.applicable !== true) return [];
  if (!Array.isArray(value.points)) throw new TypeError("Invalid recommendation report points");
  const rows = value.points.map(fields);
  const verdict: Record<string, string> = { pass: "达标", fail: "未达标", invalid: "无效", unassessed: "未判定" };
  const tag: Record<string, string> = { "not-requested": "base", hit: "已命中", miss: "未命中", unverified: "未验证" };
  const lines = ["## 推荐性能", "", `场景 ${escaped(String(value.scenario))} · 快路 ${tag[String(value.fast)] ?? "未知"}`, ""];
  if (value.protocol === "vllm") lines.push(
    "vLLM-GR · 每个请求返回一个三段 SID。输出吞吐按 SID 分量统计，服务 usage 独立保存在逐请求记录中。服务未导出 GR 分段计数、SGLang 快路和候选分数。", "");
  if (value.scenario === "north-star") {
    const north = fields(value.northStar);
    const missing = Array.isArray(north.missingLengths) && north.missingLengths.length ? `（缺档 ${north.missingLengths.join(" / ")}）` : "";
    lines.push(`五档有效测量 ${value.complete ? "齐全" : "不完整"}${missing} · 预算 ${escaped(String(north.budgetVersion ?? "legacy-eager"))}（910B2 ${escaped(String(north.gate ?? "eager"))}）L=128 ${verdict[String(north.l128)] ?? "未判定"}，五档整体${verdict[String(north.overall)] ?? "未判定"} · 同 session L=128 ${verdict[String(value.l128)] ?? "未判定"}`, "");
  }
  lines.push(...table(["目标长度 / 并发", "状态", "有效请求 / 计划", "正式 prompt 数", "E2E p50 (ms)", "同 session eager (ms)", "差额 (ms)", "快路状态", "快路 / decode forward", "快路 (%)"], rows.map(r => [
    r.length + " / " + (r.concurrency ?? 1), r.valid ? "有效" : (Array.isArray(r.invalidReasons) && r.invalidReasons.length ? r.invalidReasons.join("，") : "缺少有效测量"),
    `${r.successfulRequests}/${r.requests}`, r.prompts, number(r.p50Ms), r.baselineStatus === "mismatch" ? "条件不匹配" : number(r.baselineMs),
    number(r.deltaMs), tag[String(r.fastpathStatus)] ?? "未验证", `${r.fastpathForward ?? "—"}/${r.decodeForward ?? "—"}`, typeof r.fastpathRatio === "number" ? number(100 * r.fastpathRatio, 1) : "—",
  ])));
  lines.push("### 客户端正式请求", "",
    "时延单位为 ms。成功响应进入时延分布，SID 和分数分别校验。逐请求字段 ttftMs 沿用原始 GR 脚本口径：非流式请求收到完整响应时才看到首个 token，因此 ttftMs = e2eMs。流式 TTFT、ITL 和 TPOT 无法观测。均摊耗时按 E2E 与返回 token 数计算。", "",
    ...table(["长度 / 并发", "请求成功 / 失败", "SID 合法 / 分数有限", "E2E mean", "p50", "p95", "p99", "输出 token 总数 / 均值", "E2E/token (ms)", "窗口 (s)", "QPS"], rows.map(r => {
      const c = fields(r.client), t = fields(c.e2eMs);
      return [r.length + " / " + (r.concurrency ?? 1), `${c.success ?? "—"}/${c.failed ?? "—"}`, `${c.sidValidRequests ?? "—"}/${c.scoresFiniteRequests ?? "—"}`,
        ...["mean", "p50", "p95", "p99"].map(key => number(t[key])), `${c.outputTokens ?? "—"}/${number(c.meanOutputTokens)}`, number(c.tpotMs), number(c.wallElapsedSeconds, 6), number(c.qps)];
    })));
  lines.push(...table(["长度 / 并发", "成功请求/s", "输入 token/s", "输出 token/s", "总 token/s"], rows.map(r => {
    const c = fields(r.client);
    return [r.length + " / " + r.concurrency, ...["successfulRequestsPerSecond", "inputTokensPerSecond", "outputTokensPerSecond", "totalTokensPerSecond"].map(k => number(c[k]))];
  })));
  if (rows.some(r => r.engine)) {
    lines.push("### 引擎采样", "",
      ...table(["长度 / 并发", "指标（含标签）", "窗口前", "窗口后", "均值", "峰值", "增量", "状态"], rows.flatMap(r => {
        const engine = fields(r.engine), window = fields(engine.window), point = r.length + " / " + r.concurrency;
        const series = Array.isArray(engine.series) ? engine.series.map(fields) : [];
        if (!series.length) return [[point, "无可用样本", "—", "—", "—", "—", "—", engine.status ?? "unavailable"]];
        return series.map(s => {
          const w = fields(window[String(s.series)]);
          return [point, s.series, number(s.before), number(s.after), number(w.mean), number(w.peak), number(s.delta), engine.status];
        });
      })));
  }
  if (rows.some(r => r.diagnostics != null)) {
    const stages = ["prefill", "pf_sel", "decode1", "decode2", "tail"];
    lines.push("### 服务端阶段", "", "阶段占比以 span 均值为分母。client 为 E2E 均值减去 span 均值，cli% 以 E2E 均值为分母。", "",
      ...table(["长度 / 并发", "span (ms)", "client (ms)", "cli%", ...stages.map(name => name + " (ms / %)"), "占比最大阶段"], rows.map(r => {
        const d = fields(r.diagnostics), times = fields(d.stageMs), shares = fields(d.shares);
        return [r.length + " / " + (r.concurrency ?? 1), number(times.span), number(d.clientGapMs), number(d.clientPercent, 1),
          ...stages.map(key => number(times[key]) + " / " + number(shares[key], 1)), d.dominant];
      })),
      ...table(["长度 / 并发", "admission (ms)", "prefill commit (ms)", "decode commit (ms)", "overshoot (ms)", "step (ms)", "selection (ms)", "步数/请求", "overshoot 次数比", "overshoot 时间比"], rows.map(r => {
        const d = fields(r.diagnostics), times = fields(d.stageMs);
        return [r.length + " / " + (r.concurrency ?? 1), ...["admission", "prefillCommit", "decodeCommit", "overshoot"].map(key => number(times[key])),
          ...["stepMs", "selectionMs", "stepsPerRequest", "overshootRatio", "overshootWallShare"].map(key => number(d[key]))];
      })),
      ...table(["长度 / 并发", "admitted / finished groups", "prefill forward", "decode steps", "decode forward / selection"], rows.map(r => {
        const c = fields(fields(r.diagnostics).counts);
        return [r.length + " / " + (r.concurrency ?? 1), `${c.groups_admitted ?? "—"} / ${c.groups_finished ?? "—"}`, c.prefill_forward, c.decode_steps,
          `${c.decode_forward ?? "—"} / ${c.decode_selection ?? "—"}`];
      })),
      ...table(["长度 / 并发", "快路 groups / rows", "skip no_plan / gate / group", "异常次数", "异常摘要", "schema", "decode calls / graph / FIA / FA / paged / sinks / beam graph / SDPA", "PID snapshot / sched / attn"], rows.map(r => {
        const d = fields(r.diagnostics), c = fields(d.counts), p = fields(d.processIds);
        const counts = (keys: string[]) => keys.map(k => c[k] ?? "—").join(" / ");
        return [r.length + " / " + (r.concurrency ?? 1), counts(["shared_prefix_groups", "shared_prefix_rows"]), counts(["shared_prefix_skip_no_plan", "shared_prefix_skip_gate", "shared_prefix_skip_group"]),
          c.shared_prefix_exception, d.exceptionNote, c.gr_counter_schema, counts(["decode_api_calls", "decode_api_graph", "decode_api_fia", "decode_api_fa", "decode_api_paged", "decode_api_sinks", "decode_api_beam_graph", "sdpa_decode_calls"]),
          ["gr_pid_snapshot", "gr_pid_sched", "gr_pid_attn"].map(k => p[k] ?? "—").join(" / ")];
      })));
  }
  if (value.scenario === "north-star") {
    lines.push("### 原脚本历史预算", "", "本次测量为客户端完整请求 E2E。历史预算源自 profiler 推理段，2026-11-23 的同机 graph/eager 不含 HTTP 和准入；910B1 graph 为跨机参考。同协议实测对照见上表。", "",
      ...table(["长度 / 并发", "门槛 (ms)", "与门槛差额 (ms)", "910B2 graph (ms)", "910B2 eager (ms)", "与 eager 差额 (ms)", "p50 / eager", "910B1 graph (ms)", "p50 / graph"], rows.map(r => {
        const h = fields(r.historical);
        return [r.length + " / " + (r.concurrency ?? 1), number(h.gateMs), number(h.deltaGateMs), number(h.graph910b2Ms), number(h.eagerMs), number(h.deltaEagerMs), number(h.eagerRatio), number(h.graphMs), number(h.graphRatio)];
      })));
    const profile = fields(fields(value.northStar).historicalEagerProfile);
    if (profile.length) lines.push(`历史 910B2 eager 在 L=${profile.length} 时记录了 ${profile.kernels} 个 kernel，Stage ${profile.stageUs} μs，op_total ${profile.opTotalUs} μs，Free ${profile.freeUs} μs。`, "");
  }
  return lines;
}

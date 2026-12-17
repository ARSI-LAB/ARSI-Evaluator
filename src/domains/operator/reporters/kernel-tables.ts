import { columns, cells, heading, type Content } from "../../shared/report-blocks.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { expectRecord } from "../../../core/validation/input.js";

const number = (value: unknown, digits = 6) => typeof value === "number" && Number.isFinite(value)
  ? value.toFixed(digits).replace(/\.?0+$/u, "") : "—";

function safePath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\\") && !/[\u0000-\u001f]/u.test(value) &&
    value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function resultLink(row: Record<string, unknown>) {
  return typeof row.evidencePath === "string" && safePath(row.evidencePath)
    ? { label: "result.json", path: row.evidencePath + "/result.json" } : "—";
}

function range(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "—";
  const stat = expectRecord(value, "kernel metric range");
  const textValues = Array.isArray(stat.textValues) ? stat.textValues.filter((item): item is string => typeof item === "string") : [];
  if (typeof stat.minimum !== "number" || typeof stat.maximum !== "number" ||
    !Number.isFinite(stat.minimum) || !Number.isFinite(stat.maximum)) return textValues.join("; ") || "—";
  const text = stat.minimum === stat.maximum ? String(stat.minimum) : `${String(stat.minimum)}–${String(stat.maximum)}`;
  const rendered = stat.available === stat.total ? text : `${text} (${stat.available}/${stat.total})`;
  return [rendered, ...textValues].join("; ");
}

/** 详细 block 数据留在机器结果中，报告给出范围和可追溯的原始证据。 */
export function renderKernelTables(value: JsonValue | undefined): Content[] {
  if (value === undefined) return [];
  const metric = expectRecord(value, "kernel metric");
  if (!Array.isArray(metric.rows)) throw new TypeError("Invalid kernel report rows");
  const rows = metric.rows.map(value => expectRecord(value, "kernel report row"));
  if (rows.some(row => row.operation === "full-call"))
    return [heading(2, "Full-call replay"), "", columns("Task", "Precision passed", "Complete round (ms)", "Evidence"),
      ...rows.map(row => cells(String(row.unitId), `${row.valid ? row.passed : "—"}`, number(row.candidateMs), resultLink(row))), ""];
  const timingOnly = rows.some(row => row.operation === "bench");
  const lines: Content[] = timingOnly ? [heading(2, "Kernel timing"), "",
    `Measured ${number(metric.measured)} / ${number(metric.selected)}. Correctness was not checked; no candidate score or speedup is reported.`, "",
    columns("Task", "Candidate (ms)", "Timing scope", "Evidence")] : [heading(2, "算子正确性与性能"), "",
    `正确 ${number(metric.passed)} / ${number(metric.selected)}；有效计时 ${number(metric.measured)}；加速 ${number(metric.faster)}；加速比几何均值 ${number(metric.geometricMeanSpeedup)}。`, "",
    "正确性通过不代表性能提升。加速比为参考耗时 / 候选耗时；耗时只含设备 kernel，详细 profiler 重放不参与该计时。", "",
    columns("任务", "有效 / 正确", "参考种类", "参考 (ms)", "候选 (ms)", "加速比", "证据")];
  for (const row of rows) lines.push(timingOnly
    ? cells(String(row.unitId), number(row.candidateMs), String(row.timingScope ?? "—"), resultLink(row))
    : cells(String(row.unitId), `${row.valid} / ${row.passed}`, String(row.referenceKind ?? "—"), number(row.referenceMs), number(row.candidateMs), number(row.speedup), resultLink(row)),
  );
  if (!rows.some(row => row.profilingRequested === true || row.profiling != null)) {
    lines.push("", "详细 profiling 未启用。", "");
    return lines;
  }
  const kernelRows = rows.flatMap(row => {
    if (!row.profiling || typeof row.profiling !== "object" || Array.isArray(row.profiling)) return [];
    const profile = expectRecord(row.profiling, "kernel profiling summary");
    if (!Array.isArray(profile.kernels)) throw new TypeError("Invalid kernel profiling kernels");
    return profile.kernels.map(value => ({ row, kernel: expectRecord(value, "kernel profiling kernel") }));
  });
  lines.push("", heading(3, "详细 profiling"), "",
    `已请求 ${number(metric.profilingRequested)}；完成 ${number(metric.profiled)}；失败 ${number(metric.profilingErrors)}；未采集 ${number(metric.profilingUncollected)}。覆盖率以全部所选任务为分母：${number(metric.profiled)} / ${number(metric.selected)}。`, "",
    "采集状态独立记录。表格展示采集返回的 block 指标，管道比率沿用原始 CSV 单位，L2 命中率单位为 %。缺失值显示 —。", "",
    columns("任务 / kernel", "block ID", "Vector", "MTE2", "MTE3", "L2 读 / 写 (%)", "UB", "核覆盖率"));
  for (const { row, kernel } of kernelRows) {
    const values = expectRecord(kernel.values, "kernel profiling values");
    lines.push(cells(`${String(row.unitId)} / ${String(kernel.name)}`, String(kernel.selectedBlockId ?? "—"), range(values.aiv_vec_ratio), range(values.aiv_mte2_ratio), range(values.aiv_mte3_ratio), `${range(values["aiv_read_hit_rate(%)"])} / ${range(values["aiv_write_hit_rate(%)"])}`, range(values.ub_ratio), range(values.core_utilization)));
  }
  lines.push("", heading(3, "L2 缓存分析"), "",
    "结论来自已保存的 L2 规则分析，表格最多列出三条依据。完整内容见 result.json。", "",
    columns("任务 / kernel", "结论", "依据"));
  for (const { row, kernel } of kernelRows) {
    const analysis = kernel.l2CacheAnalysis && typeof kernel.l2CacheAnalysis === "object" && !Array.isArray(kernel.l2CacheAnalysis)
      ? expectRecord(kernel.l2CacheAnalysis, "kernel L2 analysis") : null;
    const evidence = Array.isArray(analysis?.evidence) ? analysis.evidence : [];
    const excerpt = evidence.filter((entry): entry is string => typeof entry === "string").slice(0, 3).join("；");
    const remaining = typeof analysis?.evidenceCount === "number" && analysis.evidenceCount > 3
      ? `；另 ${analysis.evidenceCount - 3} 条见 result.json` : "";
    const conclusion = typeof analysis?.conclusion === "string" ? analysis.conclusion : "未记录";
    lines.push(cells(`${String(row.unitId)} / ${String(kernel.name)}`, String(conclusion), String(excerpt + remaining) || "—"));
  }
  lines.push("", columns("任务", "采集状态", "错误", "完整 block 数据 / 原始证据"));
  for (const row of rows) {
    const profile = row.profiling && typeof row.profiling === "object" && !Array.isArray(row.profiling)
      ? expectRecord(row.profiling, "kernel profiling summary") : null;
    const files = new Set<unknown>(Array.isArray(profile?.artifacts) ? profile.artifacts : []);
    if (Array.isArray(profile?.kernels)) for (const value of profile.kernels) {
      const kernel = expectRecord(value, "kernel profiling kernel");
      if (Array.isArray(kernel.artifacts)) for (const file of kernel.artifacts) files.add(file);
    }
    const links = [resultLink(row)];
    if (typeof row.evidencePath === "string" && safePath(row.evidencePath)) for (const file of files) {
      if (!safePath(file)) continue;
      // 二进制采集片段仍在完整证据清单中，正文只列便于复核的表、trace 和日志。
      if (!/(?:\.csv|\.log|\/(?:trace|result|original-result)\.json)$/iu.test(file)) continue;
      links.push({ label: file, path: row.evidencePath + "/profiling/" + file });
    }
    lines.push(cells(String(row.unitId), String(String(profile?.status ?? (row.profilingRequested ? "未采集" : "未启用"))), String(profile?.error || "—"), { parts: links.flatMap((link, i) => i ? [" · ", link] : [link]) }));
  }
  lines.push("", "设备流水线、访存与算术指标见 result.json。profiling/original-result.json 保存本次采集的原始返回。", "");
  return lines;
}

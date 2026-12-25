import { renderReportSection } from "./blocks.js";
import type { Reporter, ReportContext, ReportContributor, ReportSection } from "../../core/contracts/reporter.js";
import type { MetricResults } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import { resultDirectory } from "../../core/artifacts/artifacts.js";
import { redactSecrets } from "../../config/redact.js";
import { selectedRecords } from "../metrics/records.js";
import { attemptStatus, attemptTimeoutKind, evaluationScore, evaluationPassed, isEvaluationComplete, isInvalidEvaluation, hasUnconfirmedCleanup } from "../../core/results/evaluation-outcome.js";
import { escaped, readableDuration, renderMetrics } from "./fields.js";

// UTC timestamps and measured durations can cover different intervals,
// particularly across a resume. Do not change either source of evidence.
function timingNotes(run: ResultSnapshot["run"]): string[] {
  if (!run.finishedAt || run.durationMs == null) return [];
  const span = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  const difference = Math.abs(span - run.durationMs);
  if (!Number.isFinite(span) || (span >= 0 && difference < Math.max(1000, run.durationMs * 0.01))) return [];
  return [`> UTC 起止时间相差 ${(span / 1000).toFixed(2)} 秒，记录耗时为 ${(run.durationMs / 1000).toFixed(2)} 秒。` +
    "系统校时、计时范围或续跑可能影响两者的差值。耗时指标采用记录值。", ""];
}

export function renderMarkdown(snapshot: ResultSnapshot, metrics: MetricResults, evidenceRoot = "", sections: ReportSection[] = [], labels?: ReportContributor["labels"], rendered: readonly string[] = []): string {
  const records = selectedRecords(snapshot);
  const duration = (value?: number) => value === undefined ? "—" : (value / 1000).toFixed(2);
  const durations = labels?.durations?.length ? labels.durations : [{ phase: "execute" as const, label: labels?.activity ?? "执行" }];
  const groups = Object.entries(labels?.groups ?? Object.fromEntries(
    [...new Set(records.flatMap(record => Object.keys(record.collection.groups)))].sort().map(key => [key, key])));
  const byTask = new Map(records.map(record => [record.key.unitId, record]));
  const valid = records.filter(isEvaluationComplete).length;
  const coverage = snapshot.run.units.length ? `${(valid / snapshot.run.units.length * 100).toFixed(2)}%` : "未知";
  const warnings = records.flatMap(record => (record.warnings ?? []).map(warning => ({ unitId: record.key.unitId, warning })));
  const incomplete = snapshot.run.status !== "completed" || snapshot.pendingUnitIds.length > 0 || records.some(record => !isEvaluationComplete(record));
  const incompleteEvidence = records.some(record => ["partial", "missing"].includes(record.collection.status));
  let summary = labels?.summary ?? "评测已完成。";
  if (incomplete) summary = "**未完成：本报告包含部分运行结果。**";
  else if (incompleteEvidence) summary = "评测已完成；部分证据不完整。";
  else if (warnings.length) summary = "运行已完成，存在警告。";
  const configuration = snapshot.run.configSummary === undefined ? undefined : redactSecrets(snapshot.run.configSummary);
  const configField = (name: string) => {
    const value = configuration && typeof configuration === "object" && !Array.isArray(configuration) ? configuration[name] : undefined;
    if (value === undefined || value === null) return "未记录";
    if (typeof value === "object" && !Array.isArray(value)) return typeof value.name === "string" ? escaped(value.name) : "未记录";
    return escaped(String(value));
  };
  const success = metrics["success-rate"];
  const score = success && typeof success === "object" && !Array.isArray(success) ? success : undefined;
  const noGrades = score?.applicable !== false && score?.verified === 0;
  const headline = noGrades ? "**暂无有效判分，无法据此判断正确率。**"
    : typeof score?.rate === "number" ? `**正确率 ${(score.rate * 100).toFixed(2)}%（${score.passed}/${score.denominator}）**` : undefined;
  const lines = ["# Evaluator report", "", summary, "",
    ...(headline ? [headline, ""] : []),
    ...(typeof score?.pending === "number" && score.pending > 0 && typeof score.denominator === "number" &&
      typeof score.verified === "number" && score.denominator > score.verified
      ? ["待运行题目仍计入分母，补测后结果可能变化。", ""] : []),
    ...timingNotes(snapshot.run),
    `Run: ${escaped(snapshot.run.runId)} · Status: ${escaped(snapshot.run.status)}`, "",
    "## 运行概况", "", "| 项目 | 结果 |", "| --- | --- |",
    `| Benchmark | ${configField("benchmark")} |`, `| 模型 | ${configField("model")} |`,
    `| 执行组件 | ${configField("executor")} |`, `| 环境 / 调度器 | ${configField("environment")} / ${configField("scheduler")} |`,
    `| 开始 / 结束（UTC） | ${escaped(snapshot.run.startedAt)} / ${escaped(snapshot.run.finishedAt ?? "未结束")} |`,
    `| 总耗时 | ${snapshot.run.durationMs == null ? "—" : readableDuration(snapshot.run.durationMs)} |`,
    `| 清理未确认 | ${records.filter(hasUnconfirmedCleanup).length} |`,
    `| 证据不完整 | ${records.filter(record => ["partial", "missing"].includes(record.collection.status)).length} |`,
    ...(groups.length ? [`| ${groups.map(([, name]) => escaped(name) + "不完整").join(" / ")} | ${groups.map(([key]) =>
      records.filter(record => ["partial", "missing"].includes(record.collection.groups[key]?.status ?? "")).length).join(" / ")} |`] : []), "",
    snapshot.run.source ? `已选择 ${snapshot.run.units.length} ${labels?.unit ?? "个评测单元"}；已保存 ${records.length} 条记录；待运行 ${snapshot.pendingUnitIds.length} 项。` : "来源准备尚未完成，任务集合未确定。",
    snapshot.run.source ? `有效${labels?.assessment ?? "评分"}覆盖率：${valid}/${snapshot.run.units.length}（${coverage}）。` : "覆盖率未知。",
    `执行失败 ${records.filter(record => record.executionStatus === "failed").length}；因超时终止 ${records.filter(record => attemptStatus(record) === "timeout").length}；取消 ${records.filter(record => record.executionStatus === "cancelled").length}；不支持 ${records.filter(record => attemptStatus(record) === "unsupported").length}。`,
    ...(snapshot.run.failure ? [`运行错误：${escaped(snapshot.run.failure.code)} ${escaped(snapshot.run.failure.message)}`, ""] : []),
    ...renderMetrics(metrics, rendered, new Map(labels?.durations?.map(d => [d.phase, d.label]))),
    ...sections.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id)).flatMap(section => renderReportSection(section, evidenceRoot)),
    "## Tasks", "",
    `| 任务 | 状态 | ${labels?.score ?? "评分"} | ${durations.map(d => escaped(d.label) + "用时（秒）").join(" | ")} | ${groups.map(([, name]) => escaped(name)).join(" / ") || "采集状态"} | 错误 | 证据 |`,
    "| " + Array(6 + durations.length).fill("---").join(" | ") + " |"];
  for (const id of snapshot.run.units.map(unit => unit.id)) {
    const record = byTask.get(id);
    if (!record) { lines.push(`| ${escaped(id)} | pending | ${Array(4 + durations.length).fill("—").join(" | ")} |`); continue; }
    const safe = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(record.key.attemptId) && !record.key.attemptId.endsWith(".");
    const root = `${evidenceRoot}${resultDirectory(snapshot.run, record.key)}/`;
    const evidence = safe ? `[result](${root}result.json) · [文件清单](${root}files.json)${record.trajectory ? ` · [轨迹](${root}${record.trajectory})` : ""}` : "无有效证据路径";
    const errors = [...new Set(record.errors.map(error => error.code))].join("; ");
    lines.push(`| ${escaped(id)} | ${attemptStatus(record)}${attemptTimeoutKind(record) ? ` (${attemptTimeoutKind(record)})` : ""} | ${evaluationScore(record) ?? "—"} | ${durations.map(d => duration(record.stageDurationMs?.[d.phase] ?? Object.entries(record.phaseDurationMs).find(([phase]) => phase === d.phase)?.[1])).join(" | ")} | ${groups.map(([key]) => record.collection.groups[key]?.status ?? "not-produced").join(" / ") || record.collection.status} | ${escaped(errors) || "—"} | ${evidence} |`);
  }
  for (const record of records) if (record.cleanup?.quarantine)
    lines.push("", "Isolated evidence · " + escaped(record.key.unitId) + " · " + escaped(record.cleanup.quarantine));
  const failures = records.flatMap(record => record.errors.map(error => ({ unitId: record.key.unitId, error })));
  if (failures.length) {
    const counts = new Map<string, { phase: string; code: string; tasks: Set<string>; count: number }>();
    for (const { unitId, error } of failures) {
      const key = `${error.phase}/${error.code}`, entry = counts.get(key);
      if (entry) { entry.count++; entry.tasks.add(unitId); }
      else counts.set(key, { phase: error.phase, code: error.code, tasks: new Set([unitId]), count: 1 });
    }
    const collected = failures.filter(({ error }) => error.phase === "collect").length;
    const cleaned = failures.filter(({ error }) => error.phase === "cleanup").length;
    lines.push("", "## 错误分类与处理", "",
      `异常任务 ${records.filter(record => record.errors.length).length}；错误记录 ${failures.length}（主流程 ${failures.length - collected - cleaned}；证据收集 ${collected}；资源清理 ${cleaned}）。`, "",
      "| 阶段 | 错误码 | 涉及任务数 | 记录数 |", "| --- | --- | --- | --- |");
    for (const entry of counts.values()) lines.push(`| ${entry.phase} | ${entry.code} | ${entry.tasks.size} | ${entry.count} |`);
  }
  if (warnings.length) {
    lines.push("", "## 警告", "", `警告涉及 ${new Set(warnings.map(({ unitId }) => unitId)).size} 个任务，共 ${warnings.length} 条记录。`, "",
      "| 任务 | 阶段 / 代码 | 说明 |", "| --- | --- | --- |");
    for (const { unitId, warning } of warnings) lines.push(`| ${escaped(unitId)} | ${escaped(warning.phase)} / ${escaped(warning.code)} | ${escaped(warning.message)} |`);
  }
  if (snapshot.run.remoteAttempts?.length) {
    lines.push("", "## Remote collection", "", "| 任务 | 节点 / 主机 | 收集状态 | 说明 |", "| --- | --- | --- | --- |");
    for (const item of snapshot.run.remoteAttempts.filter(item => byTask.get(item.key.unitId)?.key.attemptId === item.key.attemptId))
      lines.push(`| ${escaped(item.key.unitId)} | ${escaped(item.nodeId ?? "unknown")} / ${escaped(item.hostname ?? "unknown")} | ${item.state} | ${escaped(item.message ?? "—")} |`);
  }
  lines.push("", "## 运行文件", "",
    `[指标 JSON](metrics/index.json) · [运行清单](${evidenceRoot}manifest.json) · [保存配置](${evidenceRoot}config.yaml)`,
    ...(snapshot.run.source ? ["", `数据来源：${escaped(snapshot.run.source.source)} @ ${escaped(snapshot.run.source.revision)}`] : []));
  return lines.join("\n") + "\n";
}

export class MarkdownReporter implements Reporter {
  constructor(private contributors: readonly ReportContributor[] = []) {}
  configure(contributors: readonly ReportContributor[]) { this.contributors = contributors; }
  unitReports(snapshot: ResultSnapshot, metrics: MetricResults) {
    return this.contributors.flatMap(provider => provider.unitReports?.(snapshot, metrics) ?? []);
  }
  async render(snapshot: ResultSnapshot, metrics: MetricResults, context?: ReportContext) {
    const targets = context ? [] : this.unitReports(snapshot, metrics);
    const labels = this.contributors.find(p => p.labels)?.labels;
    if (!targets.length) {
      const evidenceRoot = context?.evidenceRoot ?? "";
      const sections = await Promise.all(this.contributors.map(p => p.sections({ snapshot, metrics, evidenceRoot })));
      return renderMarkdown(snapshot, metrics, evidenceRoot, sections.flat(), labels, this.contributors.flatMap(p => p.renderedMetrics ?? []));
    }
    const records = new Map(selectedRecords(snapshot).map(record => [record.key.unitId, record]));
    return ["# " + (labels?.index ?? "评测报告目录"), "",
      `Run: ${escaped(snapshot.run.runId)} · Status: ${escaped(snapshot.run.status)}`,
      "",
      "各评测单元的指标分别保存在独立报告中。本页仅列出整批状态及报告入口。", "",
      ...(snapshot.run.failure ? [`运行错误：${escaped(snapshot.run.failure.code)} ${escaped(snapshot.run.failure.message)}`, ""] : []),
      "| 测量点 | 状态 | 报告 | 指标 | 执行记录 |", "| --- | --- | --- | --- | --- |",
      ...targets.map(target => {
        const record = records.get(target.unitId);
        const link = record ? `[result](${resultDirectory(snapshot.run, record.key)}/result.json)` : "—";
        return `| ${escaped(target.unitId)} | ${record ? attemptStatus(record) : "pending"} | [${escaped(target.title)}](points/${target.id}/report.md) | [metrics/index.json](points/${target.id}/metrics/index.json) | ${link} |`;
      }),
      "", "请在各自报告中核对有效性、执行错误和采集状态。", ""].join("\n");
  }
}

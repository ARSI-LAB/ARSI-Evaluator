import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ReportContributor } from "../../../core/contracts/reporter.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import { readDomainResult } from "../../../core/results/codec.js";
import { plainObject } from "../../../core/validation/json.js";
import { coverage, definition, metricFile } from "../../../plugins/metrics/files.js";
import { selectedRecords } from "../../../plugins/metrics/records.js";
import { patchReplay } from "../benchmarks/patch-replay.js";
import { harnessResult } from "../result.js";

function summarize(snapshot: ResultSnapshot) {
  const pending = new Set(snapshot.pendingUnitIds);
  const records = selectedRecords(snapshot).filter(record => !pending.has(record.key.unitId));
  const rows = records.map(record => {
    const source = readDomainResult(record, patchReplay.codec);
    const verdict = (source ?? harnessResult(record))?.verdict;
    const details = verdict?.details;
    const replay = plainObject(details) && plainObject(details.replay) ? details.replay : undefined;
    const heads = plainObject(replay?.heads) ? replay.heads : undefined;
    const changed = heads && heads.beforeSolve !== heads.atCapture;
    const initial = replay?.initial === 1 || replay?.initial === 0 ? replay.initial : null;
    const score = record.assessment.status === "valid" ? record.assessment.score ?? null : null;
    return { unitId: record.key.unitId, initial, score, sourceRun: source?.sourceRun,
      headStatus: !heads ? "unknown" : !changed ? "same" : replay?.size === 0 ? "changed-empty" : "changed",
      sourceAttempt: source?.sourceAttempt, sha256: typeof replay?.sha256 === "string" ? replay.sha256 : null,
      applyCode: typeof replay?.applyCode === "number" ? replay.applyCode : null };
  });
  const denominator = rows.length;
  const selected = snapshot.run.units.length;
  const initialCount = rows.filter(r => r.initial !== null).length;
  const verified = rows.filter(r => r.score !== null).length;
  // As in Harbor, a trial without reward contributes zero to the mean.
  // A pending unit has no trial yet. Report coverage separately in both cases.
  const mean = (key: "score" | "initial") => denominator ?
    rows.reduce((sum, row) => sum + (row[key] ?? 0), 0) / denominator : null;
  const value = { selected, denominator, pending: selected - denominator, initialCount, verified,
    ungraded: denominator - verified, initialScore: mean("initial"), replayScore: mean("score"),
    differences: rows.filter(r => r.initial !== null && r.score !== null && r.initial !== r.score).length,
    applyFailures: rows.filter(r => r.applyCode !== null && r.applyCode !== 0).length,
    changedHeads: rows.filter(r => r.headStatus === "changed" || r.headStatus === "changed-empty").length,
    emptyAfterHeadChange: rows.filter(r => r.headStatus === "changed-empty").length };
  return { value, rows };
}

export class PatchScoreMetrics implements Metrics {
  readonly name = "patch-score";
  readonly reporting: ReportContributor = {
    id: "patch-score", renderedMetrics: ["patch-score"],
    sections({ snapshot }) {
      const { value, rows } = summarize(snapshot);
      const score = (v: number | null) => v === null ? "—" : (100 * v).toFixed(2) + "%";
      return [{ id: "patch-scores", blocks: [
        { type: "heading", level: 2, text: "补丁复测" },
        { type: "table", columns: ["初测", "正式复测", "已判分 / 已选", "计分分母", "无判分", "待执行", "两轮差异", "应用失败"],
          rows: [[score(value.initialScore), score(value.replayScore), value.verified + " / " + value.selected,
            value.denominator, value.ungraded, value.pending, value.differences, value.applyFailures]] },
        { type: "text", text: "正式优化指标为 patch-score 的 replayScore，取干净环境复测均值。已有试次中无判分计 0，待执行题目不计入分母。" +
          "通用 success-rate 使用不同分母。比较成绩时请核对已判分题数和已选题目。初测仅用于诊断，覆盖 " + value.initialCount + " 题。" },
        { type: "table", columns: ["题目", "初测", "复测", "补丁应用退出码", "Git HEAD", "来源运行", "来源尝试", "补丁 SHA-256"],
          rows: rows.map(row => [row.unitId, row.initial ?? "—", row.score ?? "—", row.applyCode ?? "—",
            row.headStatus === "changed-empty" ? "已变化，空补丁，已提交修改未进入复测" :
              row.headStatus === "changed" ? "已变化，仅复测当前 HEAD 之后的修改" : row.headStatus === "same" ? "未变化" : "—",
            row.sourceRun ?? "—", row.sourceAttempt ?? "—", row.sha256 ?? "—"]) },
      ] }];
    },
  };
  async compute(snapshot: ResultSnapshot) {
    const { value } = summarize(snapshot);
    return { value, files: [metricFile("quality", this.name, value, coverage(value.verified, value.selected),
      definition("initialScore", "score", "mean", "attempted", value.denominator, "higher"),
      definition("replayScore", "score", "mean", "attempted", value.denominator, "higher"))] };
  }
}

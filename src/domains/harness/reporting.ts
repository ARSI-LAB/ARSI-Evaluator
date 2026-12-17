import type { ReportContributor } from "../../core/contracts/reporter.js";
import { harnessResult } from "./result.js";
import { evaluationPassed, isEvaluationComplete, isInvalidEvaluation, attemptTimeoutKind } from "../../core/results/evaluation-outcome.js";
import { escaped } from "../../plugins/reporters/fields.js";

export const reporting = {
  id: "harness",
  labels: {
    unit: "题", activity: "解题", assessment: "评分",
    durations: [{ phase: "solve", label: "解题" }, { phase: "verify", label: "验证" }],
    groups: { "execution-trace": "轨迹", "work-products": "产物" },
  },
  sections({ snapshot }) {
    const records = snapshot.records;
    const lines = [
      `| 答对 / 答错 / 解题超时 | ${records.filter(record => isEvaluationComplete(record) && evaluationPassed(record) === true).length} / ${records.filter(record => isEvaluationComplete(record) && record.executionStatus === "completed" && evaluationPassed(record) === false).length} / ${records.filter(record => attemptTimeoutKind(record) === "agent").length} |`,
      `Agent 解题超时 ${records.filter(record => attemptTimeoutKind(record) === "agent").length}；无效 ${records.filter(isInvalidEvaluation).length}。`,
    ];
    const fallbackScores = records.flatMap(record => {
      const details = harnessResult(record)?.verdict?.details;
      return details && typeof details === "object" && !Array.isArray(details) && details.scoring === "submission-failure-zero"
        ? [{ record, details }] : [];
    });
    if (fallbackScores.length) {
      lines.push("", "## 提交错误计零分", "",
        "以下任务的评分脚本在读取或检查提交时失败。Evaluator 按失败处理规则计 0 分并纳入指标分母；这不是上游正常完成评分返回的原生分数。原始状态与奖励保存在各任务 result.json 的 result.payload.verdict.details 中。", "",
        "| 任务 | 原始诊断 |", "| --- | --- |");
      for (const { record, details } of fallbackScores) {
        const evidence = details.evidence;
        const evaluator = evidence && typeof evidence === "object" && !Array.isArray(evidence) ? evidence.evaluator : null;
        const reason = evaluator && typeof evaluator === "object" && !Array.isArray(evaluator) ? evaluator.reason : null;
        lines.push(`| ${escaped(record.key.unitId)} | ${escaped(typeof reason === "string" ? reason : "参见任务评分证据")} |`);
      }
    }
    return [{ id: "outcomes", lines }];
  },
} satisfies ReportContributor;

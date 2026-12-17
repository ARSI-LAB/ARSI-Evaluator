import type { ReportContributor } from "../../core/contracts/reporter.js";
import { harnessResult } from "./result.js";
import { evaluationPassed, isEvaluationComplete, isInvalidEvaluation, attemptTimeoutKind } from "../../core/results/evaluation-outcome.js";
import type { ReportBlock } from "../../core/contracts/reporter.js";

export const reporting = {
  id: "harness",
  labels: {
    unit: "题", activity: "解题", assessment: "评分",
    durations: [{ phase: "solve", label: "解题" }, { phase: "verify", label: "验证" }],
    groups: { "execution-trace": "轨迹", "work-products": "产物" },
  },
  sections({ snapshot }) {
    const records = snapshot.records;
    const blocks: ReportBlock[] = [
      { type: "table", columns: ["判分", "数量"], rows: [["答对 / 答错 / 解题超时", [
        records.filter(record => isEvaluationComplete(record) && evaluationPassed(record) === true).length,
        records.filter(record => isEvaluationComplete(record) && record.executionStatus === "completed" && evaluationPassed(record) === false).length,
        records.filter(record => attemptTimeoutKind(record) === "agent").length,
      ].join(" / ")]] },
      { type: "text", text: "Agent 解题超时 " + records.filter(record => attemptTimeoutKind(record) === "agent").length +
        "；无效 " + records.filter(isInvalidEvaluation).length + "。" },
    ];
    const fallbackScores = records.flatMap(record => {
      const details = harnessResult(record)?.verdict?.details;
      return details && typeof details === "object" && !Array.isArray(details) && details.scoring === "submission-failure-zero"
        ? [{ record, details }] : [];
    });
    if (fallbackScores.length) {
      blocks.push({ type: "heading", level: 2, text: "提交错误计零分" },
        { type: "notice", severity: "warning", text: "以下任务的评分脚本在读取或检查提交时失败。Evaluator 按失败处理规则计 0 分并纳入指标分母。原始状态与奖励保存在各任务 result.json 的 result.payload.verdict.details 中。" },
        { type: "table", columns: ["任务", "原始诊断"], rows: fallbackScores.map(({ record, details }) => {
          const evidence = details.evidence;
          const evaluator = evidence && typeof evidence === "object" && !Array.isArray(evidence) ? evidence.evaluator : null;
          const reason = evaluator && typeof evaluator === "object" && !Array.isArray(evaluator) ? evaluator.reason : null;
          return [record.key.unitId, typeof reason === "string" ? reason : "参见任务评分证据"];
        }) });
    }
    return [{ id: "outcomes", blocks }];
  },
} satisfies ReportContributor;

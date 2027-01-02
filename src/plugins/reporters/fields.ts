import type { JsonValue } from "../../core/contracts/task.js";
import type { MetricResults } from "../../core/contracts/metrics.js";

export function escaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_\[\]()|~]/gu, "\\$&").replace(/\r?\n/gu, " ");
}

export function readableDuration(milliseconds: number): string {
  if (milliseconds > 0 && milliseconds < 1000) return `${Number(milliseconds.toFixed(2))} 毫秒`;
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分 ${seconds % 60} 秒`;
}

function object(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function number(value: JsonValue | undefined): string {
  return typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 4 }) : "—";
}
function percent(value: JsonValue | undefined): string {
  return typeof value === "number" ? `${(value * 100).toFixed(2)}%` : "—";
}
const time = (value: JsonValue | undefined) => typeof value === "number" ? readableDuration(value) : "—";

export function renderMetrics(metrics: MetricResults, rendered: readonly string[] = [], stageLabels: ReadonlyMap<string, string> = new Map()): string[] {
  const lines: string[] = ["## Metrics", ""];
  const scoreRows: string[] = [];
  const success = object(metrics["success-rate"]);
  if (success && success.applicable !== false) {
    for (const [key, label] of [["selected", "选定题数"], ["denominator", "计分题数"], ["verified", "正常评分题数"],
      ["passed", "答对题数"], ["invalid", "无效评测"], ["pending", "待运行"]] as const)
      scoreRows.push(`| ${label} | ${number(success[key])} |`);
    scoreRows.push(`| 正确率 | ${success.verified === 0 ? "—" : percent(success.rate)} |`);
  }
  const harbor = object(metrics["harbor-score"]);
  if (harbor && harbor.applicable !== false) {
    scoreRows.push(`| 平均奖励 | ${harbor.verified === 0 ? "—" : number(harbor.meanReward)} |`);
    const verification = object(harbor.verification);
    if (verification && Array.isArray(verification.reviewUnitIds)) {
      scoreRows.push(`| 原始零奖励（含无效判分） | ${number(verification.rawZeros)} |`,
        `| 验证基础设施异常 | ${number(verification.infrastructure)} |`,
        `| 测试执行完整且未通过 | ${number(verification.verifiedFailures)} |`,
        `| 判分待复核 | ${verification.reviewUnitIds.length} |`);
    }
    for (const [name, value] of Object.entries(object(harbor.dimensions) ?? {}))
      scoreRows.push(`| 奖励 ${escaped(name)} | ${number(value)} |`);
  }
  const quality = object(metrics["quality-score"]);
  if (quality && quality.applicable !== false) {
    scoreRows.push(`| 平均质量分 | ${number(quality.mean)} |`, `| 质量评分样本数 | ${number(quality.measured)} |`);
    for (const [name, value] of Object.entries(object(quality.simpleqa) ?? {}))
      scoreRows.push(`| ${escaped(name)} | ${/Rate$|accuracy|f1/iu.test(name) ? percent(value) : number(value)} |`);
  }
  if (scoreRows.length) lines.push("### 评分", "", "| 指标 | 结果 |", "| --- | --- |", ...scoreRows, "");

  const duration = object(metrics.duration);
  if (duration) {
    lines.push("### 耗时", "", "| 指标 | 结果 |", "| --- | --- |", `| 整批运行 | ${time(duration.runWallTimeMs)} |`);
    const preparationBudgets = Array.isArray(duration.preparation) ? duration.preparation.filter(value => {
      const timings = object(value)?.environmentTimeouts;
      return Array.isArray(timings) && timings.length > 0;
    }) : [];
    if (Array.isArray(duration.preparation) && duration.preparation.length) {
      const elapsed = duration.preparation.map(value => object(value)?.wallTimeMs);
      const total = elapsed.every(value => typeof value === "number")
        ? elapsed.reduce<number>((sum, value) => sum + (typeof value === "number" ? value : 0), 0) : null;
      lines.push(`| 环境准备耗时 | ${time(total)} |`);
    }
    const stages: [string, JsonValue | undefined][] = [["单题执行", duration.units]];
    const labels: Record<string, string> = { prepare: "任务准备", environment: "环境启动", install: "运行时安装", execute: "执行",
      transfer: "产物传输", collect: "证据收集", cleanup: "资源清理", store: "结果保存" };
    for (const [phase, value] of Object.entries(object(duration.phases) ?? {})) stages.push([labels[phase] ?? phase, value]);
    for (const [stage, value] of Object.entries(object(duration.stages) ?? {})) stages.push([stageLabels.get(stage) ?? stage, value]);
    lines.push("", "| 阶段 | 平均用时 | 最短用时 | 最长用时 | 任务数 |", "| --- | --- | --- | --- | --- |");
    for (const [label, value] of stages) {
      const stats = object(value);
      if (stats) lines.push(`| ${escaped(label)} | ${time(stats.meanMs)} | ${time(stats.minMs)} | ${time(stats.maxMs)} | ${number(stats.count)} |`);
    }
    lines.push("");
    if (preparationBudgets.length) {
      lines.push("| 准备轮次 | 整轮上限（秒） | 环境基础时限（秒） | 准备并发 | 放宽系数 | 实际环境时限（秒） |",
        "| --- | --- | --- | --- | --- | --- |");
      for (const value of preparationBudgets) {
        const round = object(value);
        if (!round) continue;
        const timings = Array.isArray(round.environmentTimeouts) ? round.environmentTimeouts.map(object) : [];
        const range = (key: string) => {
          const values = timings.flatMap(timing => typeof timing?.[key] === "number" ? [Number(timing[key])] : []);
          if (!values.length) return "—";
          const min = values.reduce((a, b) => Math.min(a, b)), max = values.reduce((a, b) => Math.max(a, b));
          return min === max ? String(min) : `${min}–${max}`;
        };
        lines.push(`| ${escaped(String(round.id))} | ${round.budgetSeconds === null ? "未设置" : number(round.budgetSeconds)} | ${range("baseSeconds")} | ${range("concurrency")} | ${range("multiplier")} | ${range("timeoutSeconds")} |`);
      }
      lines.push("");
    }
  }

  const usage = object(metrics.usage);
  const cumulative = object(metrics["attempt-accounting"]);
  const tokens = Array.isArray(cumulative?.meters) ? cumulative.meters.map(object).filter(m =>
    m?.source === "executor" && m.unit === "token" && !m.stage && typeof m.id === "string") : [];
  const cumulativeTokens = object(cumulative?.usage) ?? (tokens.length ? Object.fromEntries(tokens.map(m => [String(m?.id),
    { ...m, partialAttempts: cumulative?.partialAttempts ?? null }])) : undefined);
  if (usage || cumulativeTokens) {
    const scopes = [usage, cumulativeTokens];
    const row = (label: string, format: (scope: typeof usage) => string) =>
      lines.push(`| ${label} | ${scopes.map(format).join(" | ")} |`);
    const count = (label: string, key: string, base?: string) => row(label, scope => {
      const field = object(scope?.[key]);
      const covered = field?.covered, known = base && object(scope?.[base])?.covered;
      const partial = typeof known === "number" && typeof covered === "number" && covered > 0 && covered < known;
      return number(field?.total) + (partial ? `（${covered}/${known}）` : "");
    });
    lines.push("### 模型用量", "", "| 指标 | 最终结果 | 运行累计（含重试） |", "| --- | ---: | ---: |");
    count("Input Tokens", "inputTokens");
    count("├ Cached Input Tokens", "cacheReadTokens", "inputTokens");
    row("└ Uncached Input Tokens", scope => number(scope?.uncachedInputTokens));
    count("Output Tokens", "outputTokens");
    count("└ Reasoning Tokens", "reasoningTokens", "outputTokens");
    count("**Total Tokens**", "totalTokens");
    row("Cache Hit Rate", scope => percent(scope?.cacheHitRate));
    row("Token Accounting Completeness", scope => percent(scope?.tokenAccountingCompleteness));
    if (scopes.some(scope => object(scope?.cacheWriteTokens)?.total != null))
      count("Cache Write Tokens", "cacheWriteTokens", "inputTokens");
    if (scopes.some(scope => object(scope?.costUsd)?.total != null))
      row("Cost (USD)", scope => {
        const cost = object(scope?.costUsd);
        const value = cost?.total, covered = cost?.covered, known = scope?.selected;
        if (typeof value !== "number") return "—";
        return value.toLocaleString("en-US", { maximumFractionDigits: 10 }) +
          (typeof covered === "number" && typeof known === "number" && covered < known ? `（${covered}/${known}）` : "");
      });
    row("覆盖记录", scope => `${number(object(scope?.totalTokens)?.covered)} / ${number(scope?.selected ?? (scope === cumulativeTokens ? cumulative?.attempts : null))}`);
    row("不完整记录", scope => number(scope?.incompleteRecords ?? object(scope?.totalTokens)?.partialAttempts));
    lines.push("");
    const models = scopes.map(scope => object(scope?.modelUsage));
    const names = new Set(models.flatMap(group => Object.keys(group ?? {})));
    const missing = scopes.map(scope => scope?.unattributedTokens);
    const showMissing = missing.some(value => typeof value === "number" && value > 0);
    if (names.size || showMissing) {
      lines.push("#### 按模型统计", "", "| 模型 | 最终结果 Token | 运行累计 Token |", "| --- | ---: | ---: |");
      for (const name of [...names].sort())
        lines.push(`| ${escaped(name)} | ${models.map(group => number(object(group?.[name])?.totalTokens)).join(" | ")} |`);
      if (showMissing) lines.push("| **未归属** | " + missing.map(value => number(value)).join(" | ") + " |");
      lines.push("");
    }
  }

  const builtins = new Set(["success-rate", "harbor-score", "quality-score", "duration", "usage", "attempt-accounting", ...rendered]);
  const extraRows: string[] = [];
  const extra = (name: string, value: JsonValue) => {
    if (value !== null && typeof value === "object" && Object.keys(value).length) {
      for (const [key, item] of Object.entries(value)) extra(`${name}.${key}`, item);
    } else extraRows.push(`| ${escaped(name)} | ${escaped(value === null ? "—" : typeof value === "string" ? value : JSON.stringify(value))} |`);
  };
  for (const [name, value] of Object.entries(metrics)) if (!builtins.has(name)) extra(name, value);
  if (extraRows.length) lines.push("### 其他指标", "", "| 指标 | 结果 |", "| --- | --- |", ...extraRows, "");
  return lines;
}

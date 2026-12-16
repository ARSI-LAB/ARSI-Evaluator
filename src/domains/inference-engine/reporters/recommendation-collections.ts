import type { ResultSnapshot } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { expectRecord } from "../../../core/validation/input.js";
import { escaped } from "../../../plugins/reporters/fields.js";

export function recommendationDataSource(snapshot: ResultSnapshot, runRoot = ""): string[] {
  const source = snapshot.run.source;
  if (source?.source !== "recommendation:local") return [];
  const meta = expectRecord(source.metadata, "recommendation source"), digest = meta.generatedManifestSha256;
  const manifest = typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest)
    ? ` · [生成数据清单](${runRoot}../datasets/${digest}/dataset.json) · 清单 SHA-256 \`${digest}\`` : "";
  return [`数据模式 \`${manifest ? "generated" : "files"}\` · 输入 revision \`${source.revision}\`${manifest}`, ""];
}

export function profilingTable(value: JsonValue | undefined, root = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.applicable !== true || !Array.isArray(value.points)) return [];
  const lines = ["## NPU 算子采集", "", "| 长度 / 并发 | 设备证据 | 导出目录 | Stage (μs) | Computing (μs) | Free (μs) | Kernel 数 | 设备耗时最高的算子 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"];
  for (const point of value.points) {
    const p = expectRecord(point, "profiling point");
    const profile = p.profile ? expectRecord(p.profile, "profile") : {};
    const exports = Array.isArray(profile.exports) ? profile.exports : [];
    if (!exports.length) lines.push(`| ${p.length} / ${p.concurrency} | 缺少采集 | — | — | — | — | — | — |`);
    for (const data of exports) {
      const e = expectRecord(data, "profile export"), stage = expectRecord(e.stageUs ?? {}, "stage");
      const top = Array.isArray(e.topDevice) && e.topDevice.length ? expectRecord(e.topDevice[0], "operator") : null;
      const target = String(p.attempt) + "/profiling/" + String(e.artifactDirectory ?? "trace").split("/").map(encodeURIComponent).join("/");
      lines.push(`| ${p.length} / ${p.concurrency} | ${p.valid ? "有效" : "不完整"} | [trace](${root}${target}/) | ${stage.Stage ?? "—"} | ${stage.Computing ?? "—"} | ${stage.Free ?? "—"} | ${e.kernelCount ?? "—"} | ${top ? escaped(String(top.name)) + " (" + top.deviceUs + " μs)" : "—"} |`);
    }
    if (Array.isArray(p.errors) && p.errors.length) lines.push(`| ${p.length} / ${p.concurrency} | 采集诊断 | ${escaped(p.errors.join(" / "))} | — | — | — | — | — |`);
  }
  for (const point of value.points) {
    const p = expectRecord(point, "profiling point");
    if (!p.profile) continue;
    const profile = expectRecord(p.profile, "profile");
    const counters = expectRecord(profile.counters ?? {}, "profile counters");
    lines.push("", "### L=" + p.length + ", c=" + p.concurrency, "",
      `采集窗口内快路 / Decode forward 为 ${counters.shared_prefix_forward ?? "—"} / ${counters.decode_forward ?? "—"}。`);
    if (profile.categories) {
      lines.push("", "| 诊断类别 | 状态 | 覆盖数 | 来源或缺失原因 |", "| --- | --- | --- | --- |");
      for (const [name, item] of Object.entries(expectRecord(profile.categories, "profile categories"))) {
        const c = expectRecord(item, "coverage");
        lines.push(`| ${escaped(name)} | ${escaped(String(c.status))} | ${c.observed}/${c.expected} | ${escaped(String(c.reason ?? c.source))} |`);
      }
    }
    for (const data of Array.isArray(profile.exports) ? profile.exports : []) {
      const e = expectRecord(data, "profile export");
      lines.push("", `导出 ${escaped(String(e.artifactDirectory ?? e.directory))} · 算子来源 ${escaped(String(e.operatorSource ?? "—"))}`,
        "", `设备算子合计 ${e.operatorDeviceUs ?? "—"} μs，Host 算子合计 ${e.operatorHostUs ?? "—"} μs，Kernel Duration / Wait 为 ${e.kernelDurationUs ?? "—"} / ${e.kernelWaitUs ?? "—"} μs。`);
      for (const [field, label, time] of [["topDevice", "设备算子", "deviceUs"], ["topHost", "Host 算子", "hostUs"], ["topKernelWait", "Kernel 等待", "waitUs"]] as const) {
        const list = e[field];
        if (!Array.isArray(list) || !list.length) continue;
        lines.push("", "| " + label + " | 次数 | 合计 (μs) |", "| --- | --- | --- |");
        for (const item of list) {
          const row = expectRecord(item, "operator");
          lines.push(`| ${escaped(String(row.name))} | ${row.count ?? "—"} | ${row[time] ?? "—"} |`);
        }
      }
    }
  }
  return [...lines, ""];
}

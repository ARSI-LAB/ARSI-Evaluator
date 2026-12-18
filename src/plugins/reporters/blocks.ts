import type { ReportBlock, ReportCell, ReportSection } from "../../core/contracts/reporter.js";
import { evidencePath } from "../../core/artifacts/artifacts.js";
import { escaped } from "./fields.js";

function cell(value: ReportCell, root: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Invalid report number");
    return String(value);
  }
  if (typeof value === "string") return escaped(value);
  if ("parts" in value) return value.parts.map(part =>
    typeof part !== "string" && "code" in part ? "\x60" + part.code.replaceAll("\x60", "").replace(/[\r\n]/gu, " ").replaceAll("|", "\\|") + "\x60" : cell(part, root)).join("");
  const dataset = /^\.\.\/datasets\/[a-f0-9]{64}\/dataset\.json$/u.test(value.path);
  const directory = value.path.endsWith("/");
  const path = (dataset ? value.path : evidencePath(directory ? value.path.slice(0, -1) : value.path)).split("/").map(segment =>
    encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
  return "[" + escaped(value.label) + "](" + root + path + (directory ? "/" : "") + ")";
}

export function renderReportSection(section: ReportSection, evidenceRoot = ""): string[] {
  const lines: string[] = [];
  for (const block of section.blocks) {
    switch (block.type) {
      case "heading":
        if (![2, 3, 4].includes(block.level)) throw new TypeError("Invalid heading level");
        lines.push("#".repeat(block.level) + " " + escaped(block.text));
        break;
      case "text": lines.push(cell(block.text, evidenceRoot)); break;
      case "notice": lines.push("> " + (block.severity === "warning" ? "**Warning** " : "") + escaped(block.text)); break;
      case "list": lines.push(...block.items.map(item => "- " + cell(item, evidenceRoot))); break;
      case "evidence": lines.push(cell(block, evidenceRoot)); break;
      case "table": {
        const width = block.columns.length;
        if (!width || block.rows.some(row => row.length !== width)) throw new TypeError("Invalid report table width");
        const row = (values: readonly ReportCell[]) => "| " + values.map(v => cell(v, evidenceRoot)).join(" | ") + " |";
        lines.push(row(block.columns), "| " + block.columns.map(() => "---").join(" | ") + " |");
        for (const values of block.rows) lines.push(row(values));
        break;
      }
      default: throw new TypeError("Invalid report block");
    }
    lines.push("");
  }
  return lines;
}

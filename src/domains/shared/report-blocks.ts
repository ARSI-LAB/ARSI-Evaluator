import type { ReportBlock, ReportCell } from "../../core/contracts/reporter.js";

type Table = { type: "table"; columns: string[]; rows: ReportCell[][] };
export type Content = string | Exclude<ReportBlock, { type: "table" }> | Table | { row: ReportCell[] };
export const columns = (...names: string[]): Table => ({ type: "table", columns: names, rows: [] });
export const cells = (...row: ReportCell[]) => ({ row });
export const heading = (level: 2 | 3 | 4, text: string): Content => ({ type: "heading", level, text });

/** Keep raw cell values and relative links until the selected renderer runs. */
export function diagnosticBlocks(items: Content[]): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  let table: Table | undefined;
  for (const item of items) {
    if (typeof item === "string") {
      if (item) { table = undefined; blocks.push({ type: "text", text: item }); }
    } else if ("row" in item) {
      if (!table) throw new Error("Diagnostic row without columns");
      table.rows.push(item.row);
    } else {
      table = item.type === "table" ? { ...item, rows: [...item.rows] } : undefined;
      blocks.push(table ?? item);
    }
  }
  return blocks;
}

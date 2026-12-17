import type { ReportContributor } from "../../core/contracts/reporter.js";
import { renderKernelTables } from "./reporters/kernel-tables.js";

export const reporting = {
  renderedMetrics: ["kernel"],
  id: "operator",
  sections: ({ metrics, evidenceRoot }) => [{ id: "kernel", lines: renderKernelTables(metrics["kernel"], evidenceRoot) }],
} satisfies ReportContributor;

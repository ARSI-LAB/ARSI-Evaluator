import { diagnosticBlocks } from "../shared/report-blocks.js";
import type { ReportContributor } from "../../core/contracts/reporter.js";
import { renderKernelTables } from "./reporters/kernel-tables.js";

export const reporting = {
  renderedMetrics: ["kernel"],
  id: "operator",
  sections: ({ metrics }) => [{ id: "kernel", blocks: diagnosticBlocks(renderKernelTables(metrics["kernel"])) }],
} satisfies ReportContributor;

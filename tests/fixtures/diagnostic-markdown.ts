import { renderReportSection } from "../../src/plugins/reporters/blocks.js";
import { diagnosticBlocks, type Content } from "../../src/domains/shared/report-blocks.js";

export const markdown = (items: Content[]): string => renderReportSection({ id: "test", blocks: diagnosticBlocks(items) }).join("\n");

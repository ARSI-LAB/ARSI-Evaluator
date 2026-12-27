import { reporting as contribution } from "../../../src/domains/harness/reporting.js";
import { renderMarkdown as renderBase } from "../../../src/plugins/reporters/markdown.js";

export function renderMarkdown(snapshot: Parameters<typeof renderBase>[0], metrics: Parameters<typeof renderBase>[1], evidenceRoot = ""): string {
  return renderBase(snapshot, metrics, evidenceRoot, contribution.sections({ snapshot, metrics, evidenceRoot }), contribution.labels);
}

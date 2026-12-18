import { planLayout } from "../../../src/core/results/layout.js";

export function testUnits(ids: string[]) {
  return planLayout({}, ids.map(id => ({ id, recordKey: id })));
}

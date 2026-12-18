import { expect, test } from "vitest";
import { planLayout, resultIndex } from "../../src/index.js";
import { mixedSnapshot } from "../fixtures/results/mixed-run/fixture.js";

test("only public names become paths, including collisions across nodes", () => {
  const refs = ["ABC", "abc", "CON", "../escape", "a".repeat(300), "private"].map(id => ({ id, recordKey: "secret" }));
  const protocol = { evidenceName: ({id}: {id: string}) => id === "private" ? "" : id };
  const units = planLayout(protocol, refs);
  expect(new Set(units.map(u => u.directory.toLowerCase())).size).toBe(refs.length);
  expect(planLayout(protocol, [...refs].reverse()).reverse()).toEqual(units);
  expect(units.at(-1)?.directory).toMatch(/^[0-9a-f]{64}$/u);
  for (const {directory} of units) expect(directory).toMatch(/^[a-z0-9_-]{1,128}$/iu);
  expect(JSON.stringify(units)).not.toContain("secret");
});

test("one index row per selected unit including pending ones", () => {
  const rows = [...resultIndex(mixedSnapshot)];
  expect(rows.map(item => item.unitId)).toEqual(["pass", "wrong", "error", "pending"]);
  expect(rows.at(-1)).toMatchObject({ executionStatus: "pending", path: null, attemptId: null });
  expect(rows[0]?.path).toMatch(/\/result.json$/u);
});

import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";

const read = (name: string) => readFile(new URL("../collector/view/" + name + ".js", import.meta.url), "utf8");

// Exercise the same plain scripts that power both the Collector and single-file export.
async function evidenceView() {
  const scripts = await Promise.all([read("core"), read("evidence")]);
  const controls = new Map<string, { value: string }>();
  const body = { scrollTop: 0 };
  const panel = {
    innerHTML: "", hidden: true, addEventListener() {}, replaceChildren() { this.innerHTML = ""; },
    querySelector: () => body, querySelectorAll: () => [],
  };
  const document = {
    getElementById(id: string) {
      if (id === "caseEvidence") return panel;
      const control = { value: "", setAttribute() {} };
      if (!controls.has(id)) controls.set(id, control);
      return controls.get(id);
    },
  };
  const context = { document, getLang: () => "zh", tr: (name: string) => name,
    argPreview: () => "", CUR_EPOCH: "run", SNAP: { docs: [] }, window: {} };
  const api = runInNewContext(scripts.join("\n") + "\n" +
    "({ render(oc,steps) { build({steps}); caseView.render(oc); return caseView.withContext(visibleRows()).map(r=>r.kind); }," +
    " marker(oc){ return trajMeta({status:'completed'},oc).cls; }," +
    " matches:caseView.matches, more(rows){REWARDS_EPOCH=CUR_EPOCH; REWARDS=rows; return caseView.moreMatches();} })", context) as {
      render: (row: unknown, steps: object[]) => string[];
      marker: (row: object) => string;
      matches: (row: unknown) => boolean;
      more: (labels: object[]) => string;
    };
  return { ...api, panel, filter(id: string, value: string) {
    const el = controls.get(id);
    if (!el) throw new Error("Missing control " + id);
    el.value = value;
  } };
}

test("the task panel appears before a trajectory exists, without a tentative score or leaking a previous task", async () => {
  const view = await evidenceView();
  const task = { inputs: [{ prompt: "Build /app/filter.py <example>" }] };
  const row = { task_id: "bench/filter", attempt_id: "a", live: true, revision: 2, stage: "preparing",
    harness: { live: true, stage: "preparing", task } };
  view.render(row, []);
  expect(view.panel.hidden).toBe(false);
  expect(view.panel.innerHTML).toContain("Build /app/filter.py &lt;example&gt;");
  expect(view.panel.innerHTML).toContain("准备中");
  expect(view.panel.innerHTML).toContain("当前不判定");
  expect(view.panel.innerHTML).toContain("未知");
  view.render({ ...row, outcome: "unavailable" }, []);
  expect(view.panel.innerHTML).toContain("运行已结束");
  expect(view.panel.innerHTML).not.toContain("当前不判定");
  view.render({ task_id: "another", attempt_id: "a", outcome: "failed", selected: true, harness: {} }, []);
  expect(view.panel.innerHTML).toContain("未通过");
  expect(view.panel.innerHTML).not.toContain("filter.py");
});

test("a completed execution is not a passing verdict in the trajectory rail", async () => {
  const view = await evidenceView();
  expect(view.marker({ live: true, stage: "verifying" })).toBe("warn");
  expect(view.marker({ outcome: "failed", reward: 0 })).toBe("bad");
  expect(view.marker({ outcome: "score_only", reward: 1 })).toBe("none");
  expect(view.marker({ outcome: "unavailable" })).toBe("none");
  expect(view.marker({ outcome: "passed" })).toBe("");
});

test("links require an unambiguous call and compaction sits between the relevant turns", async () => {
  const view = await evidenceView();
  const row = { task_id: "u", attempt_id: "a", live: true, stage: "solving", harness: {
    live: true, stage: "solving",
    resources: { items: [{ name: "audit", type: "skill", facts: { read: "yes" }, events: [0] }],
      events: [{ fact: "read", callId: "read-1", status: "yes" }] },
    context: [{ fact: "compaction", source: "pi", turn: 1, compaction: {
      status: "completed", tokensBefore: 9000, usage: { inputTokens: 315, outputTokens: 24 } } },
    { fact: "stop", source: "pi", turn: 2, inputAfterCompaction: 970 }],
  } };
  const first = { step_id: 4, source: "agent", tool_calls: [{ function_name: "read", tool_call_id: "read-1" }] };
  const rows = view.render(row, [first, { step_id: 5, source: "agent" }]);
  expect(rows.indexOf("compaction")).toBeGreaterThan(rows.indexOf("agent"));
  expect(rows.indexOf("compaction")).toBeLessThan(rows.lastIndexOf("agent"));
  expect(view.panel.innerHTML).toContain('data-case-step="4"');
  expect(view.panel.innerHTML).toContain("339");
  expect(view.panel.innerHTML).toContain("970");
  view.render({ ...row, revision: 5 }, [first, { ...first, step_id: 5 }]);
  expect(view.panel.innerHTML).not.toContain("data-case-step");
});

test("unit, skill and phase filters also address attempts outside the recent trajectory window", async () => {
  const view = await evidenceView();
  const row = { task_id: "group/filter", attempt_id: "a", skills: ["audit"], live: true, stage: "solving", harness: {} };
  view.render(row, []);
  view.filter("caseTask", "FILTER");
  view.filter("caseSkill", "AUD");
  view.filter("caseFilter", "solving");
  expect(view.matches(row)).toBe(true);
  expect(view.matches({ ...row, skills: [] })).toBe(false);
  expect(view.matches({ ...row, task_id: "unrelated" })).toBe(false);
  expect(view.matches({ ...row, outcome: "unavailable" })).toBe(false);
  expect(view.more([row, ...Array.from({ length: 105 }, (_, i) => ({ ...row, task_id: String(i) }))]))
    .toContain('data-unit="group/filter"');
  view.filter("caseFilter", "passed");
  expect(view.matches(row)).toBe(false);
  expect(view.matches({ ...row, live: false, outcome: "passed" })).toBe(true);
});

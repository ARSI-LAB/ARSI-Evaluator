/** Match judgments by task ID. Only the counts and rates go into the public delta. */
import { round } from "./num.js";

type Obj = Record<string, unknown>;

// Only flag a reward drop that clears both the relative and absolute thresholds.
const REWARD_REL_DROP = 0.2;
const REWARD_ABS_DROP = 0.1;

function indexTasks(outcomes: Obj[]) {
  const tasks = new Map<string, Obj>();
  let judged = 0;
  for (const outcome of outcomes) {
    if (outcome.success != null) judged++;
    if (outcome.task_id) tasks.set(String(outcome.task_id), outcome);
  }
  return { tasks, judged };
}

export function compareTasks(outcomes: Obj[], previousOutcomes: Obj[]) {
  const parent = indexTasks(previousOutcomes);
  const current = indexTasks(outcomes);
  let samples = 0;
  let passedBoth = 0;
  let rewardPairs = 0;
  const regressed: string[] = [];
  const improved: string[] = [];
  const rewardDrops: { task_id: string; before: number; after: number; delta: number }[] = [];
  for (const [unitId, outcome] of current.tasks) {
    const previous = parent.tasks.get(unitId);
    if (!previous) continue;
    const before = previous.reward;
    const after = outcome.reward;
    const scored = typeof before === "number" && typeof after === "number";
    if (scored) rewardPairs++;
    if (outcome.success != null && previous.success != null) {
      samples++;
      // SQLite returns 0/1 while direct callers can supply booleans.
      if (Boolean(outcome.success) !== Boolean(previous.success)) {
        if (outcome.success) improved.push(unitId);
        else regressed.push(unitId);
        continue;
      }
      if (outcome.success) passedBoth++;
    }
    if (!scored || before <= 0) continue;
    const drop = before - after;
    if (drop >= REWARD_ABS_DROP && drop / before >= REWARD_REL_DROP) {
      rewardDrops.push({ task_id: unitId, before: round(before, 4), after: round(after, 4), delta: round(-drop, 4) });
    }
  }
  const paired = {
    current_only: current.judged - samples,
    parent_only: parent.judged - samples,
    samples,
    current: samples ? round((passedBoth + improved.length) / samples, 4) : null,
    parent: samples ? round((passedBoth + regressed.length) / samples, 4) : null,
    change: samples ? round((improved.length - regressed.length) / samples, 4) : null,
    improved: improved.length,
    regressed: regressed.length,
    unchanged: samples - improved.length - regressed.length,
  };
  return {
    paired,
    rewardPairs,
    improved: improved.sort(),
    regressed: regressed.sort(),
    rewardDrops: rewardDrops.sort((a, b) => a.delta - b.delta),
    hasBinaryResults: current.judged + parent.judged > 0,
  };
}

export type TaskComparison = ReturnType<typeof compareTasks>;

import type { ExecutionFacts, MeterObservation, Usage } from "../contracts/result.js";

type Accounting = NonNullable<ExecutionFacts["accounting"]>;

export function tokenMeters({ usage, cost, currency, complete }: {
  usage: Usage; cost: number | null; currency: string | null; complete: boolean;
}): Accounting {
  const { modelUsage, costUsd, ...tokens } = usage;
  if (costUsd != null) { cost = costUsd; currency = "USD"; }
  const observations: MeterObservation[] = Object.entries(tokens).map(([id, value]) =>
    ({ id, value, unit: "token", source: "executor", complete: complete && value !== null }));
  if (currency) observations.push({ id: "cost", value: cost, unit: currency, source: "executor", complete: complete && cost !== null });
  return { observations, complete, ...(modelUsage && { modelUsage }) };
}

export function meterValue(accounting: Accounting | undefined, id: string, unit = "token") {
  return accounting?.observations.find(m => m.source === "executor" && m.id === id && m.unit === unit && !m.stage)?.value ?? null;
}

export function meterKey({ id, source, unit, stage }: MeterObservation) {
  return JSON.stringify([source, id, unit, stage]);
}

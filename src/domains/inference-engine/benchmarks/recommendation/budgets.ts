export const currentBudget = "gr-a2-2026-11-23";

export function verifyBudgetVersion(value: unknown): void {
  if (value !== currentBudget) throw new TypeError("Unsupported recommendation budgetVersion: " + String(value));
}

// The 910B2 graph budget determines the verdict. Eager is a same-machine reference only.
export const graph910b2: Record<number, number> = { 128: 35.22, 512: 36.90, 1024: 41.01, 5120: 84.58, 10240: 169.99 };
export const eager910b2: Record<number, number> = { 128: 68.10, 512: 73.56, 1024: 70.07, 5120: 111.01, 10240: 196.00 };

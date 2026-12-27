type Obj = Record<string, unknown>;

export function asObject(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

export function listOf(value: unknown): Obj[] {
  return Array.isArray(value) ? (value as Obj[]) : [];
}

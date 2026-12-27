/** Numeric helpers that keep the collector's rounding predictable. */

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

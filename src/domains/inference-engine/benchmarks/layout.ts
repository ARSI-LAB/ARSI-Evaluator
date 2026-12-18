export function measurementDirectory(concurrency: import("../../../core/contracts/task.js").JsonValue | undefined): string {
  if (concurrency && typeof concurrency === "object" && !Array.isArray(concurrency)) {
    const { inputLength, concurrency: load } = concurrency;
    if (typeof inputLength !== "number" || typeof load !== "number" || !Number.isSafeInteger(inputLength) || inputLength < 1 || !Number.isSafeInteger(load) || load < 1)
      throw new Error("Invalid length/concurrency measurement point");
    return `L${inputLength}-c${load}`;
  }
  if (concurrency === null) return "configured";
  if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Unknown measurement point");
  return `c${concurrency}`;
}

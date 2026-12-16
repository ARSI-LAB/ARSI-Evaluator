import { validateSnapshot } from "../../core/results/codec.js";
import { inferenceCodec } from "../../domains/inference-engine/result.js";
import { resolve } from "node:path";
import { compareRecommendation } from "../../domains/inference-engine/benchmarks/recommendation/compare.js";
import { LocalRunStore } from "../../plugins/stores/local.js";

async function readRun(directory: string) {
  const store = new LocalRunStore();
  try {
    await store.open(resolve(directory));
    const snapshot = await store.snapshot();
    validateSnapshot(snapshot, inferenceCodec);
    return snapshot;
  } finally {
    await store.close();
  }
}

export async function compareRecommendationRuns(baseDirectory: string, fastDirectory: string) {
  return compareRecommendation(await readRun(baseDirectory), await readRun(fastDirectory));
}

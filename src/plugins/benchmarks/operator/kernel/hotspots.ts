import { expectNonEmptyString, expectRecord } from "../../../../core/validation/input.js";
import type { KernelTimingSample } from "./timing.js";

type KernelHotspot = { name: string; launchCount: number; durationUs: number; share: number };
export type AssessmentHotspots = { caseId: string; seed: number; candidateSha256: string; candidateTreeSha256: string; kernels: KernelHotspot[] };
export const HOTSPOT_SCOPE = "observed-candidate-hotspot";

function byDuration(a: KernelHotspot, b: KernelHotspot): number {
  return b.durationUs - a.durationUs || (a.name < b.name ? -1 : Number(a.name > b.name));
}

export function summarizeHotspots(candidate: KernelTimingSample, identity: Omit<AssessmentHotspots, "kernels">): AssessmentHotspots {
  const groups = new Map<string, KernelHotspot>();
  let total = 0;
  for (const row of candidate.rows) {
    if (row.step < candidate.warmup) continue;
    const kernel = groups.get(row.name) ?? { name: row.name, launchCount: 0, durationUs: 0, share: 0 };
    kernel.launchCount++;
    kernel.durationUs += row.durationUs;
    total += row.durationUs;
    groups.set(row.name, kernel);
  }
  const kernels = [...groups.values()].sort(byDuration);
  for (const kernel of kernels) kernel.share = kernel.durationUs / total;
  return { ...identity, kernels };
}

/** Independent capture consumes the sorted assessment receipt from the same candidate, case and seed. */
export function parseAssessmentHotspots(value: unknown): AssessmentHotspots {
  const data = expectRecord(value, "assessedHotspots");
  const caseId = expectNonEmptyString(data.caseId, "hotspot caseId");
  const candidateSha256 = expectNonEmptyString(data.candidateSha256, "hotspot candidate digest");
  const candidateTreeSha256 = data.candidateTreeSha256;
  if (typeof candidateTreeSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(candidateTreeSha256))
    throw new Error("Missing or invalid candidate tree digest in hotspot receipt; rerun evaluate before profiling");
  const seed = data.seed;
  if (!/^[a-f0-9]{64}$/u.test(candidateSha256) || typeof seed !== "number" || !Number.isSafeInteger(seed) ||
      !Array.isArray(data.kernels) || !data.kernels.length) throw new Error("Invalid assessed hotspot identity or kernel list");
  const names = new Set<string>();
  const kernels = data.kernels.map((entry): KernelHotspot => {
    const row = expectRecord(entry, "assessed kernel");
    const name = expectNonEmptyString(row.name, "assessed kernel name");
    const { durationUs, share, launchCount } = row;
    if (names.has(name) || /[\u0000-\u001f]/u.test(name) || typeof launchCount !== "number" || !Number.isSafeInteger(launchCount) ||
        launchCount < 1 || typeof durationUs !== "number" || !Number.isFinite(durationUs) || durationUs < 0 ||
        typeof share !== "number" || !Number.isFinite(share) || share < 0 || share > 1) throw new Error("Invalid assessed kernel");
    names.add(name);
    return { name, launchCount, durationUs, share };
  });
  const total = kernels.reduce((sum, kernel) => sum + kernel.durationUs, 0);
  if (!Number.isFinite(total) || total <= 0 || kernels.some((kernel, i) =>
    (i > 0 && byDuration(kernels[i - 1]!, kernel) > 0) || Math.abs(kernel.share - kernel.durationUs / total) > 1e-9))
    throw new Error("Invalid assessed hotspot order or duration shares");
  return { caseId, candidateSha256, candidateTreeSha256, seed, kernels };
}

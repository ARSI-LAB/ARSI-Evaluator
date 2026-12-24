import {satisfies,valid,validRange} from 'semver';
import {RuntimeError} from './runtime-process.js';
export function assertHarnessVersionCompatible(actualVersion: string, versionRange: string): void {
  const actual = valid(actualVersion);
  if (actual === null) {
    throw new RuntimeError(
      "SOURCE_CHANGED",
      `harness version must be valid semver, got ${JSON.stringify(actualVersion)}`,
    );
  }
  const range = validRange(versionRange.replaceAll(",", " "));
  if (range === null) {
    throw new RuntimeError(
      "SOURCE_CHANGED",
      `declared harness version range is not valid semver: ${JSON.stringify(versionRange)}`,
    );
  }
  if (!satisfies(actual, range,{includePrerelease:true})) {
    throw new RuntimeError(
      "SOURCE_CHANGED",
      `harness version ${JSON.stringify(actualVersion)} does not satisfy declared range ${JSON.stringify(versionRange)}`,
    );
  }
}

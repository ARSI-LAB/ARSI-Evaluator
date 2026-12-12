import { expect, test } from "vitest";
import { versionMatches } from "../../src/infrastructure/runtime-installation/version.js";

test.each([
  ["24.22.1", "24.x", true], ["26.0.0", "24.x", false], ["26.0.0", ">=22.19.0", true],
  ["22.18.0", ">=22.19.0", false], ["24.22.2", "24.22.1", false], ["24.22.1", "^24.0.0", true],
  ["24.22.1", "any", true], ["24.22.1", "invalid", false],
] as const)("matches %s with %s", (actual, wanted, pass) => {
  expect(versionMatches(actual, wanted)).toBe(pass);
});

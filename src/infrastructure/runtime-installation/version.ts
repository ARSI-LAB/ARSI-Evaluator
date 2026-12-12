import { satisfies } from "semver";

export function versionMatches(actual: string, expected: string): boolean {
  const requirement = expected.trim();
  return requirement === "" || requirement === "any" || requirement === "*" ||
    satisfies(actual, requirement);
}

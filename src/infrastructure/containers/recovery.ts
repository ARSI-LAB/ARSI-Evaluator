import type { AttemptKey } from "../../core/contracts/result.js";
import { DOCKER_ATTEMPT_LABEL, dockerAttemptLabels } from "./attempt-labels.js";
import type { DockerCommand } from "./runtime-contract.js";
import { missingDockerContainer, removeDockerContainer } from "./cleanup.js";

export type InspectedContainer = {
  Config?: { Labels?: Record<string, string> };
  Image?: string;
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean }[];
};

// A timed-out removal can complete after ps listed the original container.
export async function inspectRecoveryContainer(command: DockerCommand, id: string, signal: AbortSignal): Promise<InspectedContainer | undefined> {
  if (!/^[a-f0-9]{12,64}$/u.test(id)) throw new Error("Invalid Docker container identity during recovery");
  let stdout: string;
  try { ({ stdout } = await command(["inspect", id], { signal })); }
  catch (error) {
    signal.throwIfAborted();
    if (missingDockerContainer(error, id)) return;
    throw error;
  }
  const inspected: unknown = JSON.parse(stdout);
  if (!Array.isArray(inspected) || inspected.length !== 1 || !inspected[0] || typeof inspected[0] !== "object")
    throw new Error("Invalid Docker recovery inspection");
  return inspected[0];
}

/** The three allocation labels jointly identify resources; never prune by name. */
export async function recoverDockerAttempts(
  command: DockerCommand,
  keys: AttemptKey[],
  signal: AbortSignal,
): Promise<void> {
  for (const key of keys) {
    signal.throwIfAborted();
    const expected = dockerAttemptLabels(key);
    const output = await command(
      [
        "ps",
        "--all",
        "--quiet",
        ...Object.entries(expected).flatMap(([name, value]) => ["--filter", `label=${name}=${value}`]),
      ],
      { signal },
    );
    const ids = output.stdout.trim().split(/\s+/u).filter(Boolean);
    for (const id of ids) {
      const inspected = await inspectRecoveryContainer(command, id, signal);
      if (!inspected) continue;
      const actual = inspected.Config?.Labels;
      if (
        !actual ||
        Object.entries(expected).some(([name, value]) => actual[name] !== value) ||
        !["solve", "verify"].includes(actual[DOCKER_ATTEMPT_LABEL.phase] ?? "")
      )
        throw new Error("Docker recovery label identity changed");
      await removeDockerContainer(command, id, signal);
    }
  }
}

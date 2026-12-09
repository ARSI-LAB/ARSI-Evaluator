import { expect, test } from "vitest";
import { join, resolve } from "node:path";
import { inferenceSshArguments } from "../../src/application/diagnostics/inference.js";

test("inference diagnostics honor managed SSH trust files and strict host checking", () => {
  const directory = resolve("tests/fixtures");
  const sshConfigFile = join(directory, "managed-ssh-config");
  const knownHostsFile = join(directory, "managed-known-hosts");
  const identityFile = join(directory, "managed-key");
  const args = inferenceSshArguments({
    host: "server",
    user: "bench",
    port: 2222,
    identityFile: "managed-key",
    knownHostsFile: "managed-known-hosts",
    sshConfigFile: "managed-ssh-config",
  }, directory);
  expect(args).toEqual(expect.arrayContaining([
    "StrictHostKeyChecking=yes",
    "-F", sshConfigFile,
    "-o", `UserKnownHostsFile=${knownHostsFile}`,
    "-p", "2222",
    "-i", identityFile,
  ]));
});

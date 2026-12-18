import { driverContract } from "arsi-evaluator";
import { aisbenchCommands } from "./experiment-commands.js";
import { aisbenchTarget } from "./inference-target.js";
import type { Context } from "@deepseek-ai/cordis";
import { readProfileDirectory } from "arsi-evaluator";
import { parseAisbenchSshConfig } from "./config.js";
import { AisbenchSshDriver } from "./driver.js";
import { expectRecord, rejectUnknown } from "./validation.js";
import { profileDirectory, verifyResources } from "./ssh/bundle.js";

import { AisbenchBenchmark } from "./native-benchmark.js";
import { parseNativeConfig } from "./native-config.js";
import { AisbenchPerformanceMetrics } from "./native-results.js";

export { parseAisbenchSshConfig } from "./config.js";
export type { AisbenchSshConfig, AisbenchWorkload } from "./config.js";
export { AisbenchSshDriver } from "./driver.js";

export { AisbenchBenchmark, AisbenchPerformanceMetrics, parseNativeConfig };
export const inject = ["evaluator"];

function emptyConfig(value: unknown): Record<string, never> {
  rejectUnknown(expectRecord(value, "AISBench reporting config"), [], "AISBench reporting config");
  return {};
}

export async function apply(ctx: Context): Promise<void> {
  await verifyResources();
  for (const profile of await readProfileDirectory(profileDirectory)) ctx.evaluator.registerProfile(profile);
  ctx.evaluator.register("benchmark", "aisbench", parseNativeConfig, (config, runtime) => new AisbenchBenchmark(config, runtime), undefined, aisbenchCommands);
  ctx.evaluator.register("metrics", "aisbench-performance", emptyConfig, () => new AisbenchPerformanceMetrics());
  ctx.evaluator.registerComponent(driverContract, "aisbench-ssh", parseAisbenchSshConfig, (config, runtime) => {
    const driver = new AisbenchSshDriver({ ...config, remote: { ...config.remote, ssh: { ...config.remote.ssh,
      ...(config.remote.ssh.identityFile === undefined ? {} : { identityFile: runtime.resolvePath(config.remote.ssh.identityFile) }),
      ...(config.remote.ssh.knownHostsFile === undefined ? {} : { knownHostsFile: runtime.resolvePath(config.remote.ssh.knownHostsFile) }),
      ...(config.remote.ssh.sshConfigFile === undefined ? {} : { sshConfigFile: runtime.resolvePath(config.remote.ssh.sshConfigFile) }) } } }, runtime);
    return driver;
  }, undefined, { binding: aisbenchTarget });
}

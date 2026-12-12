import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadNetworkConfig } from "../../dist/config/network.js";
import { storedNetworkTemplate } from "../../dist/config/network-schema.js";
import { NetworkRuntime } from "../../dist/infrastructure/network/runtime.js";
import { dockerBuildNetwork } from "../../dist/infrastructure/containers/build-network.js";
import { createDockerImagePuller } from "../../dist/infrastructure/containers/image-pull.js";
import { runDockerCommand } from "../../dist/infrastructure/containers/command.js";
import { PlatformCapabilityDetector } from "../../dist/infrastructure/containers/platform.js";

export async function deploymentNetwork(configPath) {
  const network = new NetworkRuntime(await loadNetworkConfig(configPath));
  const build = dockerBuildNetwork(network);
  const command = (args, options) => runDockerCommand("docker", args, options);
  const pull = createDockerImagePuller(command, { network });
  return {
    network, build,
    async acquire(reference, signal) {
      const platform = await new PlatformCapabilityDetector(command).nativePlatform(signal);
      return (await pull(reference, platform, signal)).reference;
    },
    async rewriteDockerfile(path) { await writeFile(path, build.recipe(await readFile(path, "utf8"))); },
    async composeOverride(directory, services, signal) {
      await mkdir(directory, { recursive: true });
      const template = storedNetworkTemplate(network.document.template);
      if (JSON.stringify(template).includes("[runtime-provided]")) throw new Error("Deployment network credentials must use environment references");
      const templateFile = join(directory, "network.json");
      await writeFile(templateFile, JSON.stringify(template), { mode: 0o600 });
      const variables = [...new Set([...JSON.stringify(template).matchAll(/\$\{([A-Za-z_]\w*)\}/gu)].map(match => match[1]))];
      const definitions = Object.fromEntries(services.map(name => [name, { environment: { EVALUATOR_NETWORK_CONFIG: "/etc/arsi-evaluator/network.json",
        ...Object.fromEntries(variables.map(name => [name, `\${${name}:?Required by network YAML}`])) },
        volumes: [`${templateFile.replaceAll("\\", "/")}:/etc/arsi-evaluator/network.json:ro`] }]));
      const image = await this.acquire("docker:28.5.1-dind", signal);
      for (const name of ["docker-a", "docker-b"]) definitions[name] = { image, pull_policy: "never",
        labels: { "org.arsi.evaluator.network": network.document.digest },
        environment: { HTTP_PROXY: "${EVALUATOR_DAEMON_HTTP_PROXY}", HTTPS_PROXY: "${EVALUATOR_DAEMON_HTTPS_PROXY}", NO_PROXY: "${EVALUATOR_DAEMON_NO_PROXY}" } };
      const path = join(directory, "network-compose.json");
      await writeFile(path, JSON.stringify({ services: definitions }), { mode: 0o600 });
      const proxy = network.settings.proxy.daemon;
      return { path, env: { EVALUATOR_DAEMON_HTTP_PROXY: proxy.http ?? "", EVALUATOR_DAEMON_HTTPS_PROXY: proxy.https ?? "", EVALUATOR_DAEMON_NO_PROXY: proxy.noProxy.join(",") } };
    },
    dispose: () => network.dispose(),
  };
}

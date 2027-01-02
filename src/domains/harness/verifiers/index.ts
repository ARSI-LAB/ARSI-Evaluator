import { verifierContract } from "../contracts.js";
import type { Context } from "@deepseek-ai/cordis";
import { HarborShellVerifier, parseShellVerifierConfig } from "./shell.js";
import { HarborPythonVerifier, parsePythonVerifierConfig } from "./python/index.js";

export function apply(ctx: Context): void {
  ctx.evaluator.registerComponent(verifierContract, "harbor-shell", parseShellVerifierConfig, (config, runtime) => new HarborShellVerifier(config, runtime));
  ctx.evaluator.registerComponent(verifierContract, "harbor-python", parsePythonVerifierConfig, (config, runtime) => new HarborPythonVerifier(config, runtime),
    { nodeLocal: { dockerExecutable: "docker" } });
}

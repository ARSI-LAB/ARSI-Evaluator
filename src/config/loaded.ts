import type { ExecutionConfig } from "../core/contracts/config.js";
import type { Deployment } from "./deployment.js";

import type { JsonValue } from "../core/contracts/task.js";

export type LoadedConfig = ExecutionConfig & { deployment?: Deployment; publicExperiment?: JsonValue };

import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { SolveResult } from "./result.js";
import type { InputModality } from "../../../core/contracts/task.js";
import type { PublicTask } from "./task.js";
import type { AttemptContext, RuntimeComponent } from "../../../core/contracts/component.js";

export interface PreparedSolver {
  inputModalities?: readonly InputModality[];
  solve(input: PublicTask, context: AttemptContext): Promise<SolveResult>;
  dispose?(signal: AbortSignal): Promise<void>;
}

export interface Solver extends RuntimeComponent {
  inputModalities?: readonly InputModality[];
  prepare?(session: EnvironmentSession, context: AttemptContext): Promise<PreparedSolver>;
  solve(input: PublicTask, session: EnvironmentSession, context: AttemptContext): Promise<SolveResult>;
}

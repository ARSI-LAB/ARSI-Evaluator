import type { SourceLock, TaskAttachment } from "../../../core/contracts/task.js";
import type { PreparedTask } from "../contracts/task.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { parseTaskAttachments } from "../../../core/validation/multimodal.js";

export function assertLockedAttachments(task: PreparedTask, source: SourceLock): void {
  const locked = new Set(source.files.map(file => file.sha256));
  for (const current of [task, ...(task.steps?.map(step => step.task) ?? [])]) {
    let attachments: TaskAttachment[];
    try { attachments = parseTaskAttachments(current.input.attachments ?? []); }
    catch (cause) { throw new EvaluatorError("TASK_DATA_INVALID", `Task ${current.input.id}: invalid attachments`, {}, { cause }); }
    for (const attachment of attachments) {
      if (!locked.has(attachment.sha256)) throw new EvaluatorError("TASK_DATA_INVALID", `Task ${current.input.id}: attachment ${attachment.path} is not part of SourceLock`);
    }
  }
}

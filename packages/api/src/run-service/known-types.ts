import type { WorkflowRegistry } from "@dee/core";
import { UnknownWorkflowTypeError } from "./contract.ts";

/**
 * Throws `UnknownWorkflowTypeError` when the service was given `workflows` and
 * they do not have the type.
 */
export function assertKnownType(
  workflows: WorkflowRegistry | undefined,
  workflowType: string,
): void {
  if (workflows !== undefined && workflows.get(workflowType) === undefined) {
    throw new UnknownWorkflowTypeError(workflowType);
  }
}

import type {
  CanUseTool,
  PermissionMode,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk/core"
import type { ExecutorPorts } from "@outer/processor/executor"

export function claudeToolPermission(
  ports: Pick<ExecutorPorts, "authorizeNativeTool">,
  permissionMode: () => PermissionMode | undefined,
): CanUseTool {
  return (toolName, input) =>
    ports
      .authorizeNativeTool({
        toolName,
        arguments: input,
        ...(permissionMode() === "auto"
          ? { reviewedByHarness: true as const }
          : {}),
      })
      .then(
        (decision): PermissionResult =>
          decision.decision === "allow"
            ? {
                behavior: "allow",
                updatedInput: { ...(decision.changedArguments ?? input) },
              }
            : { behavior: "deny", message: decision.message },
        (cause): PermissionResult => ({
          behavior: "deny",
          message: `Place authorization failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
      )
}

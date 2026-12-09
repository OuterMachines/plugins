import { tool } from "@outer/authoring"
import {
  normalizeToolProgramFailure,
  type ToolProgramBridgeExtension,
  type ToolProgramRuntimeRunnerConfig,
} from "@outer/services/execution-surface"
import {
  defineExecutionSurface,
  type ExecutionSurfaceBootstrapInput,
  type ExecutionSurfaceBootstrapResult,
  type ExecutionSurfaceToolInventoryEntry,
  ProgramReadRequest,
  ProgramToolInPlaceRequest,
  ProgramWriteRequest,
  ProgramRunRequest,
} from "@outer/services/execution-surface/runtime"
import {
  decodeLlmProgramRequest,
  llmRefusalCodeOf,
  llmRefusalMessage,
} from "@outer/services/model"
import {
  CodeModeProgramResumeInput,
  CodeModeProgramRunInput,
  CodeModeProgramToolInvocation,
  CodeModeToolResultOutput,
  createCodeModeRuntimeKernel,
} from "@outer/tool-program-runtime/code-mode-runtime"
import { Effect, Exit, Predicate, Schema, Scope } from "effect"

const SHELL_TOOL_UI_GROUP = "shell"

export type CodeModeExecutionSurfaceBootstrapResult = Omit<
  ExecutionSurfaceBootstrapResult,
  "publicToolInventory" | "runtimeState"
> & {
  publicToolInventory: ExecutionSurfaceToolInventoryEntry[]
  runtimeState: Effect.Success<
    ReturnType<typeof createCodeModeRuntimeKernel>
  >["runtimeState"]
}

function llmFailure(cause: unknown) {
  const raw = cause instanceof Error ? cause.message : String(cause)
  const code = llmRefusalCodeOf(raw)
  const message = code ? raw : llmRefusalMessage("llm_failed", raw)
  return normalizeToolProgramFailure({
    source: "tool_refusal",
    declaredCode: code ?? "llm_failed",
    declaredMessage: message,
  })
}

function placeFailure(operation: "read" | "run" | "write" | "tool") {
  return (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause)
    const interrupted = message.startsWith("interrupted: ")
    const refusal = normalizeToolProgramFailure({
      source: "tool_refusal",
      declaredCode: interrupted ? "interrupted" : `${operation}_refused`,
      declaredMessage: interrupted
        ? message
        : `${operation}_refused: ${message}`,
    })
    return Predicate.hasProperty(cause, "decided") && cause.decided === true
      ? { ...refusal, kind: "permission_denied" as const }
      : refusal
  }
}

function placeBridge(
  operation: "read" | "run" | "write" | "__outerToolInPlace",
  handler: ToolProgramBridgeExtension["handler"],
): ToolProgramBridgeExtension {
  return {
    descriptor: {
      guestPath: operation,
      inputBoundaryMode: "inbound_argument",
      outputBoundaryMode: "outbound_result",
      cancellationSupported: true,
      admissionBudget: "tool_call",
      operationKind: "registered_bridge",
    },
    handler,
  }
}

function codeModeBridgeExtensions(
  input: ExecutionSurfaceBootstrapInput,
): ToolProgramBridgeExtension[] {
  const unavailable = (operation: "read" | "run" | "write" | "tool") =>
    new Error(`${operation}() is unavailable in this program: it has no place.`)
  return [
    placeBridge("read", (value, context) =>
      Effect.tryPromise({
        try: async () => {
          if (!input.placeHost) throw unavailable("read")
          return await input.placeHost.read(
            Schema.decodeUnknownSync(ProgramReadRequest)(value),
            {
              signal: context.signal,
              executionId: context.executionId,
              ...(context.waitsOutside === undefined
                ? {}
                : { waitsOutside: context.waitsOutside }),
            },
          )
        },
        catch: placeFailure("read"),
      }),
    ),
    placeBridge("run", (value, context) =>
      Effect.tryPromise({
        try: async () => {
          if (!input.placeHost) throw unavailable("run")
          return await input.placeHost.run(
            Schema.decodeUnknownSync(ProgramRunRequest)(value),
            {
              signal: context.signal,
              callId: context.callId,
              executionId: context.executionId,
              ...(context.waitsOutside === undefined
                ? {}
                : { waitsOutside: context.waitsOutside }),
            },
          )
        },
        catch: placeFailure("run"),
      }),
    ),
    placeBridge("write", (value, context) =>
      Effect.tryPromise({
        try: async () => {
          const host = input.placeHost
          if (host?.write === undefined) throw unavailable("write")
          await host.write(
            Schema.decodeUnknownSync(ProgramWriteRequest)(value),
            {
              signal: context.signal,
              callId: context.callId,
              executionId: context.executionId,
              ...(context.waitsOutside === undefined
                ? {}
                : { waitsOutside: context.waitsOutside }),
            },
          )
          return null
        },
        catch: placeFailure("write"),
      }),
    ),
    placeBridge("__outerToolInPlace", (value, context) =>
      Effect.tryPromise({
        try: async () => {
          const host = input.placeHost
          if (host?.toolInPlace === undefined) throw unavailable("tool")
          return await host.toolInPlace(
            Schema.decodeUnknownSync(ProgramToolInPlaceRequest)(value),
            {
              signal: context.signal,
              callId: context.callId,
              executionId: context.executionId,
              ...(context.waitsOutside === undefined
                ? {}
                : { waitsOutside: context.waitsOutside }),
            },
          )
        },
        catch: placeFailure("tool"),
      }),
    ),
    {
      descriptor: {
        guestPath: "llm",
        inputBoundaryMode: "inbound_argument",
        outputBoundaryMode: "outbound_result",
        cancellationSupported: true,
        admissionBudget: "tool_call",
        operationKind: "llm",
      },
      handler: (value, context) =>
        Effect.tryPromise({
          try: async () => {
            if (!input.llmHost)
              throw new Error(
                llmRefusalMessage(
                  "llm_unavailable",
                  "llm() is unavailable in this program.",
                ),
              )
            return await input.llmHost.invoke(decodeLlmProgramRequest(value), {
              signal: context.signal,
            })
          },
          catch: llmFailure,
        }),
    },
  ]
}

export { CodeModeProgramToolInvocation }

export default defineExecutionSurface<
  ToolProgramRuntimeRunnerConfig | null,
  ExecutionSurfaceBootstrapInput,
  CodeModeExecutionSurfaceBootstrapResult
>({
  id: "code_mode",
  bootstrap(input) {
    return Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        return yield* Effect.gen(function* () {
          const kernel = yield* createCodeModeRuntimeKernel({
            ...input,
            bridgeExtensions: codeModeBridgeExtensions(input),
          })
          const runTool = tool({
            name: "program_run",
            displayName: "Run Tool Program",
            description: kernel.runToolDescription,
            schema: CodeModeProgramRunInput,
            outputSchema: CodeModeToolResultOutput,
            execute: kernel.executeRun,
          })
          const resumeTool = tool({
            name: "program_resume",
            displayName: "Resume Tool Program",
            description: kernel.resumeToolDescription,
            schema: CodeModeProgramResumeInput,
            outputSchema: CodeModeToolResultOutput,
            execute: kernel.executeResume,
          })
          const pluginId = input.execution.integration?.pluginId

          const publicToolInventory: Array<ExecutionSurfaceToolInventoryEntry> =
            [
              {
                tool: runTool,
                descriptor: {
                  name: runTool.name,
                  description: runTool.description,
                  source: "service",
                  enabled: true,
                  serviceId: "code-mode",
                  toolUi: {
                    toolId: "program_run",
                    group: SHELL_TOOL_UI_GROUP,
                  },
                  ...(pluginId ? { pluginId } : {}),
                },
                policyEnabled: true,
              },
              {
                tool: resumeTool,
                descriptor: {
                  name: resumeTool.name,
                  description: resumeTool.description,
                  source: "service",
                  enabled: true,
                  serviceId: "code-mode",
                  toolUi: {
                    toolId: "program_resume",
                    group: SHELL_TOOL_UI_GROUP,
                  },
                  ...(pluginId ? { pluginId } : {}),
                },
                policyEnabled: true,
              },
            ]
          return {
            publicToolInventory,
            runtimeState: {
              ...kernel.runtimeState,
              lifecycle: {
                dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
              },
            },
          }
        }).pipe(
          Scope.provide(scope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
          ),
        )
      }),
    )
  },
})

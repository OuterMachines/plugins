import {
  Executor,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorTurnInput,
} from "@outer/processor/executor"
import { ToolProgramPublicDiagnostic } from "@outer/services/execution-surface"
import {
  ToolProgramExecutionStatus,
  ToolProgramTrace,
} from "@outer/services/execution-surface/runtime"
import { programToolCallId } from "@outer/services/tool"
import {
  CodeModeToolResultDetails,
  renderProgramFailure,
} from "@outer/tool-program-runtime/code-mode-runtime"
import { Option, Schema } from "effect"

const PROGRAM_EXECUTOR_ID = "code-mode"

const RUN_YIELD_MS = 1000
const RESUME_YIELD_MS = 300_000

const ProgramDetailsSchema = Schema.Struct({
  execution_id: Schema.NonEmptyString,
  status: ToolProgramExecutionStatus,
  trace: Schema.optional(ToolProgramTrace),
  result: Schema.optional(Schema.Unknown),
  error_diagnostic: Schema.optional(ToolProgramPublicDiagnostic),
  effects: CodeModeToolResultDetails.fields.effects,
})
type ProgramDetails = typeof ProgramDetailsSchema.Type

const decodeProgramResult = Schema.decodeUnknownOption(
  Schema.Struct({ details: ProgramDetailsSchema }),
)
const decodeMetadata = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

type RunningProgram = { stopped: boolean }

type ProgramSession = {
  readonly ports: ExecutorPorts
  running: RunningProgram | undefined
}

function live(status: ProgramDetails["status"]) {
  return status === "pending" || status === "running" || status === "paused"
}

function resultText(details: ProgramDetails) {
  if (typeof details.result === "string") return details.result
  return details.result === undefined ? "" : JSON.stringify(details.result)
}

function failedCalls(details: ProgramDetails) {
  return (details.trace?.toolExecutions ?? []).flatMap((call) =>
    call.status === "error" || call.error !== undefined
      ? [
          `${call.path}: ${call.error?.code ?? "failed"}: ${call.error?.message ?? "the call failed"}`,
        ]
      : [],
  )
}

function programMetadata(details: ProgramDetails, body: string) {
  return {
    materializedToolProgram: decodeMetadata(
      JSON.stringify({
        executionId: details.execution_id,
        status: details.status,
        hasResult: body.trim().length > 0,
        body,
        trace: details.trace,
        errorDiagnostic: details.error_diagnostic,
        effects: details.effects,
      }),
    ),
  }
}

type ProgramCall =
  | {
      readonly name: "program_run"
      readonly arguments: {
        readonly source: string
        readonly yield_time_ms: number
      }
    }
  | {
      readonly name: "program_resume"
      readonly arguments: {
        readonly execution_id: string
        readonly yield_time_ms: number
      }
    }

async function callProgramTool(
  ports: ExecutorPorts,
  toolCallId: string,
  call: ProgramCall,
) {
  const decoded = decodeProgramResult(
    await ports.callTool({
      ...call,
      toolCallId,
      signal: new AbortController().signal,
    }),
  )
  if (Option.isNone(decoded))
    throw new ExecutorRefusal({
      code: "program_runtime_failed",
      message: `The program runtime's ${call.name} answered without the program's status.`,
    })
  return decoded.value.details
}

async function runProgram(
  ports: ExecutorPorts,
  running: RunningProgram,
  input: ExecutorTurnInput,
) {
  const program = input.program
  if (program === undefined)
    throw new ExecutorRefusal({
      code: "no_program",
      message: "This turn carries no program, so there is nothing to run.",
    })
  const toolCallId = programToolCallId(input.turnId)
  let details = await callProgramTool(ports, toolCallId, {
    name: "program_run",
    arguments: { source: program.source, yield_time_ms: RUN_YIELD_MS },
  })
  while (live(details.status) && !running.stopped)
    details = await callProgramTool(ports, toolCallId, {
      name: "program_resume",
      arguments: {
        execution_id: details.execution_id,
        yield_time_ms: RESUME_YIELD_MS,
      },
    })
  return details
}

export const programExecutor = Executor.make<ProgramSession>({
  id: PROGRAM_EXECUTOR_ID,
  name: "Program",
  description: "Runs a Task's program on the Code Mode runtime.",
  runsWithoutModel: true,
  open: (_configuration, ports) =>
    Promise.resolve({ ports, running: undefined }),
  resume: (_configuration, ports) =>
    Promise.resolve({ ports, running: undefined }),
  turn: async (session, input) => {
    const running: RunningProgram = { stopped: false }
    session.running = running
    const details = await runProgram(session.ports, running, input).finally(
      () => {
        session.running = undefined
      },
    )
    const body = resultText(details)
    const diagnostic = details.error_diagnostic
    const headline =
      diagnostic === undefined
        ? body.trim().length > 0
          ? body
          : `Materialized ToolProgram ${details.status} without output.`
        : [
            `Materialized ToolProgram ${details.status}: ${diagnostic.code}: ${diagnostic.message}`,
            ...(details.trace?.logs ?? []),
          ].join("\n\n")
    const summary = details.effects
      ? [headline, ...renderProgramFailure(details.effects)].join("\n")
      : headline
    const options = { metadata: programMetadata(details, body) }
    const failed = failedCalls(details)
    if (details.status === "completed" && failed.length > 0)
      return Executor.settle.failed(
        [
          `The program's tool call${failed.length === 1 ? "" : "s"} failed, so its run failed:`,
          ...failed,
          ...(body.trim().length > 0 ? [`It returned: ${body}`] : []),
        ].join("\n"),
        options,
      )
    if (details.status === "completed")
      return Executor.settle.succeeded(summary, options)
    return details.status === "terminated" || live(details.status)
      ? Executor.settle.canceled(summary, options)
      : Executor.settle.failed(summary, options)
  },
  steer: () => Promise.resolve(false),
  interrupt: (session) => {
    if (session.running !== undefined) session.running.stopped = true
    return Promise.resolve()
  },
  close: () => Promise.resolve(),
})

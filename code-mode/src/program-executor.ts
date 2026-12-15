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
import {
  makeIsoTimestamp,
  makeItemID,
  makePartID,
  makeTranscriptEventID,
  makeTurnID,
} from "@outer/transcript"
import type { ProcessorStreamEvent } from "@outer/processor"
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
  Schema.Struct({
    details: ProgramDetailsSchema,
    content: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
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
  return decoded.value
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
  let answer = await callProgramTool(ports, toolCallId, {
    name: "program_run",
    arguments: { source: program.source, yield_time_ms: RUN_YIELD_MS },
  })
  while (live(answer.details.status) && !running.stopped)
    answer = await callProgramTool(ports, toolCallId, {
      name: "program_resume",
      arguments: {
        execution_id: answer.details.execution_id,
        yield_time_ms: RESUME_YIELD_MS,
      },
    })
  return { ...answer, toolCallId }
}

function ranProgramPart(input: {
  readonly turnId: string
  readonly toolCallId: string
  readonly source: string
  readonly startedAt: number
  readonly failure: string | undefined
  readonly content: ReadonlyArray<unknown> | undefined
  readonly summary: string
}): ProcessorStreamEvent {
  const endedAt = Date.now()
  const time = { start: input.startedAt, end: endedAt }
  const toolInput = { source: input.source }
  return {
    type: "part.completed",
    eventID: makeTranscriptEventID(`program-run:${input.toolCallId}`),
    turnID: makeTurnID(input.turnId),
    itemID: makeItemID(`program-run:${input.toolCallId}`),
    partID: makePartID(input.toolCallId),
    final: {
      type: "tool",
      callID: input.toolCallId,
      tool: "program_run",
      state:
        input.failure === undefined
          ? {
              status: "completed",
              input: toolInput,
              output:
                input.content === undefined
                  ? input.summary
                  : JSON.stringify({ content: input.content }),
              time,
            }
          : { status: "error", input: toolInput, error: input.failure, time },
    },
    completedAt: makeIsoTimestamp(new Date(endedAt).toISOString()),
  }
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
  turn: async (session, input, emit) => {
    const running: RunningProgram = { stopped: false }
    session.running = running
    const startedAt = Date.now()
    const ran = await runProgram(session.ports, running, input).finally(() => {
      session.running = undefined
    })
    const details = ran.details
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
    const callsFailed =
      details.status === "completed" && failed.length > 0
        ? [
            `The program's tool call${failed.length === 1 ? "" : "s"} failed, so its run failed:`,
            ...failed,
            ...(body.trim().length > 0 ? [`It returned: ${body}`] : []),
          ].join("\n")
        : undefined
    emit(
      ranProgramPart({
        turnId: input.turnId,
        toolCallId: ran.toolCallId,
        source: input.program?.source ?? "",
        startedAt,
        failure:
          callsFailed ?? (details.status === "completed" ? undefined : summary),
        content: ran.content,
        summary,
      }),
    )
    if (callsFailed !== undefined)
      return Executor.settle.failed(callsFailed, options)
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

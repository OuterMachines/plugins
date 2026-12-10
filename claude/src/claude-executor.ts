import type { HarnessApproval } from "@outer/gate/contracts/space-place-permission"
import { anthropicModelEndpointAdapter } from "@outer/plugin-helpers/model-endpoint"
import { claudeToolPermission } from "#outer-plugin-claude/claude-tool-permission"
import {
  type ClaudeCodeDirectories,
  type ClaudeLaunch,
  claudeDecidesPermissions,
  claudeLaunch,
  claudeRelaunches,
  claudeSpareLaunch,
  CLAUDE_PROCESSOR_ID,
  CLAUDE_STAND_IN_ENVIRONMENT,
  claudeCodeDirectories,
  claudeCodeEnvironment,
  claudeCredentialRoute,
  claudeEffort,
  claudeRuntimePackChildEnvironment,
  ensureClaudeCodeDirectories,
} from "#outer-plugin-claude/claude-environment"
import {
  type ClaudeSdkFrame,
  type ClaudeTranscriptProjector,
  claudeCredentialRejected,
  claudeFrameUserMessageUuids,
  claudeLoginRevoked,
  claudeReportsLoginRevoked,
  claudeResultSubtype,
  claudeSessionWentIdle,
  makeClaudeTranscriptProjector,
} from "#outer-plugin-claude/claude-events"
import {
  CLAUDE_AGENT_SDK_VERSION,
  CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
  CLAUDE_CODE_RUNTIME_PACK_ID,
  CLAUDE_CODE_SUBAGENT_TOOL,
  CLAUDE_COMMAND_TOOL,
  CLAUDE_HELPER_HANDBACK_TOOL,
} from "#outer-plugin-claude/claude-native-tools"
import { CLAUDE_HARNESS_PROMPT } from "#outer-plugin-claude/claude-instructions"
import { openClaudeLlmSession } from "#outer-plugin-claude/claude-llm"
import { makeClaudeStagedServer } from "#outer-plugin-claude/claude-staged-tools"
import {
  type ClaudeBrainTask,
  CLAUDE_STAND_IN_TOOLS,
  claudeStandInFoundBySearch,
  CLAUDE_TASK_STOP_ALIASES,
  claudeStandInTools,
  type ClaudeStandInTool,
  isClaudeStandIn,
  makeClaudePlaces,
  type ClaudePlaces,
} from "#outer-plugin-claude/claude-places"
import { claudeNativeDefinitions } from "#outer-plugin-claude/claude-native-definitions"
import {
  type ClaudePlaceFacts,
  ClaudePlaceFactsSchema,
  serveClaudeModelRelay,
} from "#outer-plugin-claude/claude-model-relay"
import {
  type ClaudeUuid,
  claudeSessionFinishedReply,
  claudeSessionHoldsMessage,
  claudeSessionIdFor,
  claudeSessionTurnMessagesHeld,
  claudeSavedSession,
  claudeTurnMessageUuid,
  claudeTurnMessageUuidBase,
} from "#outer-plugin-claude/claude-session"
import {
  CLAUDE_TOOL_SEARCH_TOOL,
  type ClaudeToolUseCorrelation,
  claudeDeferredTools,
  claudeTranscriptToolName,
  makeOuterMcpBridge,
  makeClaudeToolUseCorrelation,
} from "#outer-plugin-claude/claude-tools"
import { prewarm } from "@anthropic-ai/claude-agent-sdk"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  type ClaimOptions,
  type HookCallbackMatcher,
  type HookJSONOutput,
  type Options,
  type PermissionMode,
  type Query,
  query,
  type SDKControlInterruptResponse,
  type SDKUserMessage,
  type SpareProcess,
} from "@anthropic-ai/claude-agent-sdk/core"
import type {
  ProcessorHarnessChangedToolArguments,
  ProcessorHarnessModelDescriptor,
  ProcessorMessageFile,
  ProcessorRunResult,
  ProcessorStreamEvent,
} from "@outer/processor"
import {
  Executor,
  EXECUTOR_HOST_LOST,
  EXECUTOR_REQUEST_TOO_LARGE,
  type ExecutorAfterCompaction,
  type ExecutorConfiguration,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorSteer,
  type ExecutorTurnInput,
  OUTER_MCP_SERVER_NAME,
  OUTER_MCP_TOOL_PREFIX,
  type ExecutorPromptPart,
  outerToolsInstruction,
} from "@outer/processor/executor"
import type { ProcessorHarnessModelTransportRuntime } from "@outer/processor/harness-runtime"
import { canonicalJsonBytes } from "@outer/utils/canonical-json"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import {
  Cause,
  Data,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Base64 from "effect/encoding/Base64"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"

export const CLAUDE_CODE_DEFAULT_PROCESSOR_MODEL_ID = "claude-code-default"
const STDERR_LOG_LIMIT = 2_000
const CLAUDE_COMPACTION_STOPPED_WITHIN = Duration.seconds(4)
const CLAUDE_STOPPED_POLL = Duration.millis(50)
const FAILURE_SUMMARY_LIMIT = 500
const CREDENTIAL_TEXT_PATTERN = /sk-ant-[A-Za-z0-9_-]+|Bearer\s+\S+/g
const CLI_LOG_TIMESTAMP_PREFIX = String.raw`\[(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)?|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)(?:Z|[+-]\d{2}:?\d{2})?\]`
const CLI_LOG_LEVEL_PREFIX = String.raw`\[(?:fatal|error|err|warning|warn|info|debug|trace)\]`
const CLI_PROCESS_EXIT_PREFIX = String.raw`(?:Claude Code process )?exited with code \d+(?::|\. stderr:)`
const CLI_TUI_GLYPH_PREFIX = String.raw`[\u23bf\u23fa\u25cf\u273b]`
const CLI_API_ERROR_LINE_PATTERN = new RegExp(
  String.raw`^[ \t]*(?:${CLI_PROCESS_EXIT_PREFIX}[ \t]*)?(?:[ \t\u00a0]*${CLI_TUI_GLYPH_PREFIX}[ \t\u00a0]*)?(?:${CLI_LOG_TIMESTAMP_PREFIX}[ \t]*)?(?:${CLI_LOG_LEVEL_PREFIX}[ \t]*)?API Error:(.*)$`,
  "i",
)
const TERMINAL_ESCAPE_SEQUENCE_PATTERN =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g
const CONTROL_CHARACTER_PATTERN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
const CLI_LINE_BREAK_PATTERN = /\r\n|[\n\r]/
const CREDENTIAL_REJECTION_PATTERN =
  /^\s*401\b|^\s*403\b[^\n]*(?:"type"\s*:\s*"(?:authentication_error|permission_error)"|oauth token|api key|x-api-key|bearer token)|"type"\s*:\s*"authentication_error"|authentication_failed|invalid (?:bearer token|x-api-key|api key)|oauth token (?:has )?(?:expired|revoked)/i

type ClaudeQuerySession = AsyncIterable<ClaudeSdkFrame> &
  Pick<
    Query,
    | "initializationResult"
    | "close"
    | "setPermissionMode"
    | "mcpServerStatus"
    | "stopTask"
  > & {
    readonly interrupt: (options?: {
      readonly cancelQueued: true
    }) => Promise<SDKControlInterruptResponse | undefined>
  }

type ClaudeSpareProcess = Pick<SpareProcess, "claimed" | "close"> & {
  readonly claim: (params: {
    readonly prompt: AsyncIterable<SDKUserMessage>
    readonly options: ClaimOptions
  }) => ClaudeQuerySession
}

export type ClaudeExecutorDependencies = {
  readonly query: (params: {
    readonly prompt: AsyncIterable<SDKUserMessage>
    readonly options: Options
  }) => ClaudeQuerySession
  readonly prewarm: (params: {
    readonly options: Options
  }) => Promise<ClaudeSpareProcess>
  readonly runningAsRoot: () => boolean
}

const defaultDependencies: ClaudeExecutorDependencies = {
  query: (params) => query(params),
  prewarm: (params) => prewarm(params),
  runningAsRoot: () => process.getuid?.() === 0,
}

const claudeExecutorLayer = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  NodeCrypto.layer,
)

class ClaudeOpenFailure extends Data.TaggedError("ClaudeOpenFailure")<{
  readonly message: string
}> {}

type ClaudeInput = {
  readonly messages: AsyncIterable<SDKUserMessage>
  push(message: SDKUserMessage): Promise<boolean>
  withdraw(): void
  close(): void
}

type QueuedClaudeMessage = {
  readonly message: SDKUserMessage
  readonly taken: (taken: boolean) => void
}

function makeClaudeInput(): ClaudeInput {
  const queued: Array<QueuedClaudeMessage> = []
  let closed = false
  let waiter: (() => void) | undefined
  const wake = () => {
    const resume = waiter
    waiter = undefined
    resume?.()
  }
  const withdraw = () => {
    for (const entry of queued.splice(0)) entry.taken(false)
  }
  return {
    messages: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queued.shift()
          if (next) {
            next.taken(true)
            yield next.message
            continue
          }
          if (closed) return
          await new Promise<void>((resolve) => {
            waiter = resolve
          })
        }
      },
    },
    push: (message) =>
      new Promise<boolean>((taken) => {
        if (closed) taken(false)
        else {
          queued.push({ message, taken })
          wake()
        }
      }),
    withdraw,
    close() {
      closed = true
      withdraw()
      wake()
    },
  }
}

type ClaudeTurnEnd =
  | { readonly kind: "settled" }
  | { readonly kind: "canceled" }
  | { readonly kind: "compose_failed"; readonly message: string }
  | { readonly kind: "process_failed"; readonly message: string }

type ClaudeTurn = {
  readonly emit: (event: ProcessorStreamEvent) => void
  readonly uuidBase: ClaudeUuid
  readonly heldBefore: number
  readonly pushed: Set<string>
  readonly steers: Map<string, (taken: boolean) => void>
  readonly projector: ClaudeTranscriptProjector
  readonly ended: Promise<ClaudeTurnEnd>
  readonly end: (end: ClaudeTurnEnd) => void
  readonly afterCompaction: ExecutorAfterCompaction | undefined
  readonly handingOver: Set<string>
  readonly owedNotices: Set<string>
  readonly noticed: Set<string>
  givenBackSinceCompacted: boolean
  canceled: boolean
  waitsForIdle: boolean
  quietHold: ReturnType<typeof setTimeout> | undefined
}

type ClaudeSession = {
  drained: Promise<void>
  readonly compaction: {
    pending?: {
      readonly resolve: (summary: string) => void
      readonly reject: (cause: Error) => void
    }
  }
  query: ClaudeQuerySession
  input: ClaudeInput
  readonly ports: ExecutorPorts
  readonly transport: ProcessorHarnessModelTransportRuntime
  readonly claudeSessionId: string
  readonly configDir: string
  readonly primaryDir: string
  readonly transcriptToolName: (claudeToolName: string) => string
  readonly release: () => Promise<void>
  readonly forget: () => Promise<void>
  readonly childEnded: Promise<string>
  live: ClaudeTurn | undefined
  ended: boolean
  resumedSaved: boolean
  launch: ClaudeLaunch
  readonly relaunch: (
    launch: ClaudeLaunch,
  ) => Effect.Effect<void, ExecutorRefusal>
  permissionMode: PermissionMode
  approval: HarnessApproval
  readonly runningAsRoot: boolean
  readonly places: ClaudePlaces
  readonly facts: () => Promise<ClaudePlaceFacts>
  readonly brainTasks: Map<string, ClaudeBrainTask>
  readonly backgroundCalls: Map<string, string>
  idle: boolean
  querying: boolean
  ownTurnAsked: boolean
}

function claudeModel(
  descriptor: Pick<ProcessorHarnessModelDescriptor, "id">,
): string | undefined {
  const id = descriptor.id.trim()
  return id && id !== CLAUDE_CODE_DEFAULT_PROCESSOR_MODEL_ID ? id : undefined
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function claudeFailureSummary(message: string): string {
  const redacted = message.replace(CREDENTIAL_TEXT_PATTERN, "[redacted]").trim()
  return redacted.length > FAILURE_SUMMARY_LIMIT
    ? `${redacted.slice(0, FAILURE_SUMMARY_LIMIT)}…`
    : redacted
}

function claudeProcessFailureRejectsCredential(message: string) {
  return message
    .replace(TERMINAL_ESCAPE_SEQUENCE_PATTERN, "")
    .split(CLI_LINE_BREAK_PATTERN)
    .map((line) => line.replace(CONTROL_CHARACTER_PATTERN, ""))
    .some((line) => {
      const apiError = CLI_API_ERROR_LINE_PATTERN.exec(line)
      return (
        apiError !== null &&
        CREDENTIAL_REJECTION_PATTERN.test(apiError[1] ?? "")
      )
    })
}

function refusal(code: string, message: string) {
  return new ExecutorRefusal({ code, message })
}

function preToolUseDecision(
  decision: "allow" | "deny" | "ask",
  reason?: string,
): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  }
}

function preToolUseChanged(
  updatedInput: ProcessorHarnessChangedToolArguments,
): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { ...updatedInput },
    },
  }
}

function claudeToolResultHooks(input: {
  readonly ports: Pick<ExecutorPorts, "hookNativeToolResult">
}): HookCallbackMatcher {
  return {
    hooks: [
      async (hookInput) => {
        if (hookInput.hook_event_name !== "PostToolUse") return {}
        if (hookInput.tool_name.startsWith("mcp__")) return {}
        const hooked = await input.ports.hookNativeToolResult({
          toolCallId: hookInput.tool_use_id,
          result: hookInput.tool_response,
        })
        if (hooked.kind === "unchanged") return {}
        return {
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            updatedToolOutput:
              hooked.kind === "changed" ? hooked.result : hooked.message,
          },
        }
      },
    ],
  }
}

const CLAUDE_APPROVAL_HOOK_SECONDS = 600
const CLAUDE_APPROVAL_ANSWER_MARGIN_SECONDS = 5
const CLAUDE_APPROVAL_ANSWER_WITHIN_MS =
  (CLAUDE_APPROVAL_HOOK_SECONDS - CLAUDE_APPROVAL_ANSWER_MARGIN_SECONDS) * 1000
const UNANSWERED_APPROVAL = Symbol("unanswered approval")

function answeredInTime<A>(decision: Promise<A>) {
  return Effect.runPromise(
    Effect.promise(() => decision).pipe(
      Effect.timeoutOrElse({
        duration: CLAUDE_APPROVAL_ANSWER_WITHIN_MS,
        orElse: () => Effect.succeed(UNANSWERED_APPROVAL),
      }),
    ),
  )
}

const PlaceArgumentSchema = Schema.Struct({
  place: Schema.optional(Schema.String),
})

const StandInArgumentsSchema = Schema.Record(Schema.String, Schema.Json)
type StandInArguments = Schema.Schema.Type<typeof StandInArgumentsSchema>

function standInPlace(
  given: StandInArguments,
  defaultPlace: () => string | undefined,
) {
  const named = Schema.decodeUnknownOption(PlaceArgumentSchema)(given)
  const place = Option.isSome(named) ? named.value.place : undefined
  return place === undefined || place.length === 0 ? defaultPlace() : place
}

function claudePreToolUseHook(input: {
  readonly ports: Pick<ExecutorPorts, "authorizeNativeTool">
  readonly correlation: ClaudeToolUseCorrelation
  readonly claudeDecides: () => boolean
  readonly defaultPlace: () => string | undefined
}): HookCallbackMatcher {
  return {
    timeout: CLAUDE_APPROVAL_HOOK_SECONDS,
    hooks: [
      async (hookInput) => {
        if (hookInput.hook_event_name !== "PreToolUse") return {}
        const toolName = hookInput.tool_name
        if (
          toolName === CLAUDE_HELPER_HANDBACK_TOOL &&
          hookInput.agent_id !== undefined
        )
          return {}
        if (toolName === CLAUDE_TOOL_SEARCH_TOOL)
          return preToolUseDecision("allow")
        const standIn =
          toolName.startsWith(OUTER_MCP_TOOL_PREFIX) &&
          isClaudeStandIn(claudeTranscriptToolName(toolName))
            ? claudeTranscriptToolName(toolName)
            : undefined
        if (
          toolName.startsWith(OUTER_MCP_TOOL_PREFIX) &&
          standIn === undefined
        ) {
          input.correlation.observe(
            claudeTranscriptToolName(toolName),
            hookInput.tool_use_id,
          )
          return preToolUseDecision("allow")
        }
        if (toolName.startsWith("mcp__") && standIn === undefined)
          return preToolUseDecision(
            "deny",
            "Only Outer tools are available to Claude through MCP.",
          )
        const offered = Schema.is(Schema.Record(Schema.String, Schema.Unknown))(
          hookInput.tool_input,
        )
          ? hookInput.tool_input
          : {}
        if (standIn !== undefined)
          input.correlation.observe(standIn, hookInput.tool_use_id)
        const standInArguments = Option.getOrElse(
          Schema.decodeUnknownOption(StandInArgumentsSchema)(
            hookInput.tool_input,
          ),
          (): StandInArguments => ({}),
        )
        const place =
          standIn === undefined
            ? undefined
            : standInPlace(standInArguments, input.defaultPlace)
        if (standIn !== undefined && place === undefined)
          return preToolUseDecision(
            "deny",
            "This Task has no place in use for Claude's tools to act in, so this call does not run.",
          )
        const placeless: StandInArguments = Object.fromEntries(
          Object.entries(standInArguments).filter(([name]) => name !== "place"),
        )
        const given = standIn === undefined ? offered : placeless
        const nativeName = standIn ?? toolName
        const claudeDecides =
          standIn === undefined &&
          toolName !== CLAUDE_COMMAND_TOOL &&
          input.claudeDecides()
        const decision = await answeredInTime(
          input.ports.authorizeNativeTool(
            place !== undefined
              ? {
                  toolName: nativeName,
                  toolCallId: hookInput.tool_use_id,
                  arguments: given,
                  runsChangedInput: true,
                  returnsChangedResult: true,
                  answerWithinMs: CLAUDE_APPROVAL_ANSWER_WITHIN_MS,
                  place,
                }
              : claudeDecides
                ? {
                    toolName,
                    toolCallId: hookInput.tool_use_id,
                    arguments: given,
                    runsChangedInput: true,
                    returnsChangedResult: true,
                    decidedByHarness: true,
                    answerWithinMs: CLAUDE_APPROVAL_ANSWER_WITHIN_MS,
                  }
                : {
                    toolName: nativeName,
                    toolCallId: hookInput.tool_use_id,
                    arguments: given,
                    runsChangedInput: true,
                    returnsChangedResult: true,
                    answerWithinMs: CLAUDE_APPROVAL_ANSWER_WITHIN_MS,
                  },
          ),
        ).catch(() => undefined)
        if (decision === UNANSWERED_APPROVAL)
          return preToolUseDecision(
            "deny",
            `Nobody answered the request to approve this call within ${CLAUDE_APPROVAL_HOOK_SECONDS / 60} minutes, so it did not run.`,
          )
        if (decision === undefined)
          return preToolUseDecision(
            "deny",
            "Place authorization is unavailable, so this call does not run.",
          )
        if (decision.decision !== "allow")
          return preToolUseDecision("deny", decision.message)
        if (
          toolName === CLAUDE_CODE_SUBAGENT_TOOL &&
          (decision.changedArguments ?? given).isolation !== undefined
        )
          return preToolUseDecision(
            "deny",
            "A helper agent works in this Attempt's own files on this machine, where each of its tool calls is checked; start it again without isolation.",
          )
        if (decision.changedArguments !== undefined)
          return preToolUseChanged(
            place === undefined
              ? decision.changedArguments
              : { ...decision.changedArguments, place: place },
          )
        return claudeDecides ? {} : preToolUseDecision("allow")
      },
    ],
  }
}

const CLAUDE_IMAGE_MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const
type ClaudeImageMediaType = (typeof CLAUDE_IMAGE_MEDIA_TYPES)[number]
const CLAUDE_IMAGE_MAXIMUM_BYTES = 5 * 1024 * 1024

type ClaudeImageBlock =
  | {
      readonly type: "image"
      readonly source: {
        readonly type: "base64"
        readonly media_type: ClaudeImageMediaType
        readonly data: string
      }
    }
  | { readonly type: "text"; readonly text: string }

function claudeImageCaption(file: ProcessorMessageFile, bytes: number) {
  return `Image ${file.sourcePath ?? file.path} (${file.mediaType}, ${bytes.toLocaleString("en-US")} bytes):`
}

function claudeImageMediaType(
  mediaType: string,
): ClaudeImageMediaType | undefined {
  return CLAUDE_IMAGE_MEDIA_TYPES.find((known) => known === mediaType)
}

function claudeImageBlocks(
  files: ReadonlyArray<ProcessorMessageFile>,
  session: Pick<ClaudeSession, "primaryDir" | "ports">,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const blocks: Array<ClaudeImageBlock> = []
    for (const file of files) {
      const mediaType = claudeImageMediaType(file.mediaType)
      if (mediaType === undefined) continue
      const located = path.resolve(session.primaryDir, file.path)
      const info = yield* fileSystem.stat(located).pipe(Effect.option)
      if (
        Option.isSome(info) &&
        Number(info.value.size) > CLAUDE_IMAGE_MAXIMUM_BYTES
      ) {
        session.ports.log(
          `Claude was only told the path of ${file.path}: it is larger than an image Claude takes.`,
        )
        continue
      }
      const bytes = yield* fileSystem.readFile(located).pipe(Effect.option)
      if (Option.isNone(bytes)) {
        session.ports.log(
          `Claude was not given ${file.path}: it is not in the folder.`,
        )
        continue
      }
      if (bytes.value.byteLength > CLAUDE_IMAGE_MAXIMUM_BYTES) {
        session.ports.log(
          `Claude was only told the path of ${file.path}: it is larger than an image Claude takes.`,
        )
        continue
      }
      blocks.push(
        {
          type: "text",
          text: claudeImageCaption(file, bytes.value.byteLength),
        },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: mediaType,
            data: Base64.encode(bytes.value),
          },
        },
      )
    }
    return blocks
  })
}

function claudeSessionHoldsTurn(session: ClaudeSession, turnId: string) {
  return Effect.gen(function* () {
    const uuidBase = yield* claudeTurnMessageUuidBase({
      claudeSessionId: session.claudeSessionId,
      turnId,
    })
    return yield* claudeSessionHoldsMessage({
      configDir: session.configDir,
      claudeSessionId: session.claudeSessionId,
      uuid: claudeTurnMessageUuid(uuidBase, 1),
    })
  })
}

const CLAUDE_EMPTY_REPLY = "Claude completed without assistant text."

function claudeSessionFinishedTurn(session: ClaudeSession, turnId: string) {
  return Effect.gen(function* () {
    const uuidBase = yield* claudeTurnMessageUuidBase({
      claudeSessionId: session.claudeSessionId,
      turnId,
    })
    const finished = yield* claudeSessionFinishedReply({
      configDir: session.configDir,
      claudeSessionId: session.claudeSessionId,
      uuid: claudeTurnMessageUuid(uuidBase, 1),
    })
    if (finished === undefined) return undefined
    return finished.kind === "text" ? finished.text : CLAUDE_EMPTY_REPLY
  })
}

function pushUserMessage(
  session: ClaudeSession,
  turn: ClaudeTurn,
  input: {
    readonly text: string
    readonly images: ReadonlyArray<ClaudeImageBlock>
    readonly steer?: {
      readonly byPerson: boolean
      readonly backgroundNotice?: boolean
    }
  },
) {
  const uuid = claudeTurnMessageUuid(
    turn.uuidBase,
    turn.heldBefore + turn.pushed.size + 1,
  )
  turn.pushed.add(uuid)
  if (input.steer?.backgroundNotice === true && input.images.length === 0)
    return {
      uuid,
      pushed: session.input.push(
        claudeBackgroundNoticeMessage(input.text, uuid),
      ),
    }
  const message: SDKUserMessage = {
    type: "user",
    message: {
      role: "user",
      content:
        input.images.length === 0
          ? input.text
          : [{ type: "text", text: input.text }, ...input.images],
    },
    parent_tool_use_id: null,
    uuid,
  }
  if (input.steer !== undefined)
    message.priority = input.steer.byPerson ? "now" : "next"
  if (input.steer?.byPerson === true) message.origin = { kind: "human" }
  return { uuid, pushed: session.input.push(message) }
}

function answerSteers(
  turn: ClaudeTurn,
  uuids: Iterable<string>,
  taken: boolean,
) {
  for (const uuid of uuids) {
    turn.steers.get(uuid)?.(taken)
    turn.steers.delete(uuid)
  }
}

async function cancelClaudeTurn(session: ClaudeSession, turn: ClaudeTurn) {
  turn.canceled = true
  session.input.withdraw()
  const receipt = await session.query
    .interrupt({ cancelQueued: true })
    .catch(() => {
      session.query.close()
      return undefined
    })
  answerSteers(turn, receipt?.cancelled ?? [], false)
}

function claudeTurnConsumedItsMessages(turn: ClaudeTurn) {
  const consumed = turn.projector.consumedUserMessages()
  return [...turn.pushed].every((uuid) => consumed.has(uuid))
}

function claudeOwesTheTurnNothing(session: ClaudeSession, turn: ClaudeTurn) {
  return (
    session.idle &&
    turn.handingOver.size === 0 &&
    turn.owedNotices.size === 0 &&
    !turn.projector.helpersRunning() &&
    turn.projector.outcome() !== undefined &&
    claudeTurnConsumedItsMessages(turn)
  )
}

function turnSettles(
  session: ClaudeSession,
  turn: ClaudeTurn,
  frame: ClaudeSdkFrame,
): boolean {
  const waitsForIdle = turn.projector.helperRan() || turn.waitsForIdle
  if (claudeSessionWentIdle(frame))
    return waitsForIdle && claudeOwesTheTurnNothing(session, turn)
  const subtype = claudeResultSubtype(frame)
  if (subtype === undefined) return false
  const named = claudeFrameUserMessageUuids(frame)
  if (named.length === 0 && subtype !== "success")
    return turn.canceled || claudeTurnConsumedItsMessages(turn)
  if (turn.canceled) return named.some((uuid) => turn.pushed.has(uuid))
  if (waitsForIdle) return false
  return claudeTurnConsumedItsMessages(turn)
}

function settleIfClaudeOwesNothing(session: ClaudeSession, turn: ClaudeTurn) {
  if (
    session.live === turn &&
    !turn.canceled &&
    turn.waitsForIdle &&
    claudeOwesTheTurnNothing(session, turn)
  )
    turn.end({ kind: "settled" })
  else boundTheHold(session, turn)
}

function heldQuietlyForClaude(session: ClaudeSession, turn: ClaudeTurn) {
  return (
    session.live === turn &&
    !turn.canceled &&
    turn.waitsForIdle &&
    !session.querying &&
    !turn.projector.helpersRunning() &&
    turn.projector.outcome() !== undefined &&
    !claudeOwesTheTurnNothing(session, turn)
  )
}

function whatTheHoldWaitsFor(session: ClaudeSession, turn: ClaudeTurn) {
  return [
    ...(turn.handingOver.size > 0
      ? ["the hand-over of a call to a command child to be answered"]
      : []),
    ...(turn.owedNotices.size > 0
      ? ["Claude Code's notice of a call it handed over"]
      : []),
    ...(claudeTurnConsumedItsMessages(turn)
      ? []
      : ["Claude Code to take a message"]),
    ...(session.idle ? [] : ["Claude Code to report that it is idle"]),
  ].join("; ")
}

function boundTheHold(session: ClaudeSession, turn: ClaudeTurn) {
  if (!heldQuietlyForClaude(session, turn)) {
    clearTimeout(turn.quietHold)
    turn.quietHold = undefined
    return
  }
  if (turn.quietHold !== undefined) return
  turn.quietHold = setTimeout(() => {
    turn.quietHold = undefined
    if (!heldQuietlyForClaude(session, turn)) return
    session.ports.log(
      `claude: the Task's turn ends after waiting ${CLAUDE_QUIET_HOLD_MS / 1000} s, with Claude Code doing nothing, for ${whatTheHoldWaitsFor(session, turn)}.`,
    )
    turn.end({ kind: "settled" })
  }, CLAUDE_QUIET_HOLD_MS)
}

function followHandOver(
  session: ClaudeSession,
  turn: ClaudeTurn | undefined,
  toolUseId: string,
) {
  const handing = session.places.handOver(toolUseId)
  if (handing === undefined || turn === undefined) return
  turn.waitsForIdle = true
  turn.handingOver.add(toolUseId)
  void handing
    .catch(() => false)
    .then((answered) => {
      turn.handingOver.delete(toolUseId)
      if (answered && !turn.noticed.has(toolUseId))
        turn.owedNotices.add(toolUseId)
      settleIfClaudeOwesNothing(session, turn)
    })
}

const ClaudeQueryStartedSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("init"),
})
const claudeQueryStarted = Schema.is(ClaudeQueryStartedSchema)

const ClaudeSessionRunsSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("session_state_changed"),
  state: Schema.Literals(["running", "requires_action"]),
})
const claudeSessionRuns = Schema.is(ClaudeSessionRunsSchema)

function followClaudeState(
  session: ClaudeSession,
  frame: ClaudeSdkFrame,
  notification: Option.Option<typeof TaskNotificationSchema.Type>,
) {
  if (claudeSessionWentIdle(frame)) {
    session.idle = true
    session.querying = false
  } else if (claudeSessionRuns(frame) || claudeQueryStarted(frame)) {
    session.idle = false
    session.querying = true
  } else if (claudeResultSubtype(frame) !== undefined) session.querying = false
  if (Option.isNone(notification) || notification.value.status === "stopped")
    return
  session.idle = false
  const turn = session.live
  if (turn === undefined) return
  turn.waitsForIdle = true
  const toolUseId =
    notification.value.tool_use_id ??
    session.backgroundCalls.get(notification.value.task_id)
  if (toolUseId === undefined) return
  turn.noticed.add(toolUseId)
  turn.owedNotices.delete(toolUseId)
}

function claudePermissionDeniedNote(frame: ClaudeSdkFrame) {
  const record = Schema.decodeUnknownOption(ClaudePermissionDeniedFrameSchema)(
    frame,
  )
  if (Option.isNone(record)) return undefined
  const denied = record.value
  return [
    `Claude's ${denied.decision_reason_type ?? "permission"} check denied ${denied.tool_name ?? "a tool call"}`,
    denied.decision_reason === undefined
      ? undefined
      : `: ${denied.decision_reason}`,
  ]
    .filter((part) => part !== undefined)
    .join("")
}

const ClaudePermissionDeniedFrameSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("permission_denied"),
  tool_name: Schema.optional(Schema.String),
  decision_reason_type: Schema.optional(Schema.String),
  decision_reason: Schema.optional(Schema.String),
})

const BackgroundTasksChangedSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("background_tasks_changed"),
  tasks: Schema.Array(
    Schema.Struct({
      task_id: Schema.String,
      task_type: Schema.String,
      description: Schema.String,
    }),
  ),
})
const decodeBackgroundTasksChanged = Schema.decodeUnknownOption(
  BackgroundTasksChangedSchema,
)

const TaskStartedSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("task_started"),
  task_id: Schema.String,
  tool_use_id: Schema.String,
})
const decodeTaskStarted = Schema.decodeUnknownOption(TaskStartedSchema)

const TaskNotificationSchema = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("task_notification"),
  task_id: Schema.String,
  tool_use_id: Schema.optional(Schema.String),
  status: Schema.String,
  output_file: Schema.String,
  summary: Schema.String,
})
const decodeTaskNotification = Schema.decodeUnknownOption(
  TaskNotificationSchema,
)

function claudeTaskNotificationText(
  notification: typeof TaskNotificationSchema.Type,
) {
  return [
    "<task-notification>",
    `<task-id>${notification.task_id}</task-id>`,
    ...(notification.tool_use_id === undefined
      ? []
      : [`<tool-use-id>${notification.tool_use_id}</tool-use-id>`]),
    `<output-file>${notification.output_file}</output-file>`,
    `<status>${notification.status}</status>`,
    `<summary>${notification.summary}</summary>`,
    "</task-notification>",
  ].join("\n")
}

function askForClaudesOwnTurn(
  session: ClaudeSession,
  notification: Option.Option<typeof TaskNotificationSchema.Type>,
) {
  if (Option.isNone(notification)) return
  const toolUseId =
    notification.value.tool_use_id ??
    session.backgroundCalls.get(notification.value.task_id)
  session.backgroundCalls.delete(notification.value.task_id)
  if (toolUseId !== undefined && session.places.wasHandedOver(toolUseId)) return
  const text = claudeTaskNotificationText(notification.value)
  session.ownTurnAsked = true
  void (
    session.ports.requestTurn?.({ text, woke: true }) ?? Promise.resolve(false)
  ).then(
    (told) => {
      if (!told)
        session.ports.log(
          "claude: Claude Code went on by itself after its turn, and its Task could not be given a turn for that.",
        )
    },
    (cause) =>
      session.ports.log(
        `claude: Claude Code went on by itself after its turn, and its Task could not be given a turn for that: ${errorMessage(cause)}`,
      ),
  )
}

function receiveFrame(session: ClaudeSession, frame: ClaudeSdkFrame) {
  const denied = claudePermissionDeniedNote(frame)
  if (denied !== undefined) session.ports.log(denied)
  const tasks = decodeBackgroundTasksChanged(frame)
  if (Option.isSome(tasks)) {
    session.brainTasks.clear()
    for (const task of tasks.value.tasks)
      session.brainTasks.set(task.task_id, {
        taskType: task.task_type,
        description: task.description,
      })
    for (const [taskId, toolUseId] of session.backgroundCalls)
      if (!session.brainTasks.has(taskId) && !session.places.handing(toolUseId))
        session.backgroundCalls.delete(taskId)
  }
  const started = decodeTaskStarted(frame)
  if (Option.isSome(started)) {
    session.backgroundCalls.set(
      started.value.task_id,
      started.value.tool_use_id,
    )
    followHandOver(session, session.live, started.value.tool_use_id)
  }
  const notification = decodeTaskNotification(frame)
  followClaudeState(session, frame, notification)
  const turn = session.live
  if (turn === undefined) {
    askForClaudesOwnTurn(session, notification)
    if (claudeQueryStarted(frame) && !session.ownTurnAsked)
      session.ports.log(
        "claude: Claude Code began a query of its own between the Task's turns, and no turn was asked for it.",
      )
    return
  }
  if (claudeQueryStarted(frame) && !turn.canceled) session.places.turnBegan()
  try {
    turn.projector.handle(frame)
  } catch (cause) {
    const canceled = cancelClaudeTurn(session, turn)
    turn.end({ kind: "compose_failed", message: errorMessage(cause) })
    void canceled.then(() => answerSteers(turn, [...turn.steers.keys()], true))
    return
  }
  answerSteers(turn, turn.projector.consumedUserMessages(), true)
  if (turnSettles(session, turn, frame))
    turn.end(turn.canceled ? { kind: "canceled" } : { kind: "settled" })
  else boundTheHold(session, turn)
}

async function readClaudeFrames(
  session: ClaudeSession,
  query: ClaudeQuerySession,
  current: () => boolean,
) {
  let failure: string | undefined
  try {
    for await (const frame of query) receiveFrame(session, frame)
  } catch (cause) {
    failure = errorMessage(cause)
  }
  if (!current()) return
  session.ended = true
  const turn = session.live
  if (turn === undefined) return
  if (turn.canceled) turn.end({ kind: "canceled" })
  else if (failure === undefined) turn.end({ kind: "settled" })
  else turn.end({ kind: "process_failed", message: failure })
}

function claudeSessionEnded() {
  return refusal(
    "claude_session_ended",
    "Claude's session has ended; it must be opened again.",
  )
}

const CLAUDE_REQUEST_TOO_LARGE_STATUS = 413
const CLAUDE_QUIET_HOLD_MS = 20_000

function claudeOutcomeText(projector: ClaudeTranscriptProjector) {
  const outcome = projector.outcome()
  if (outcome === undefined) return "the provider refused it as too large"
  return outcome.kind === "failed" ? outcome.message : outcome.text
}

function claudeTurnResult(
  session: ClaudeSession,
  end: ClaudeTurnEnd,
  projector: ClaudeTranscriptProjector,
): ProcessorRunResult | ExecutorRefusal {
  if (end.kind === "compose_failed")
    return Executor.settle.failed(
      `Claude turn failed: ${claudeFailureSummary(end.message)}`,
    )
  if (end.kind === "canceled")
    return session.ended
      ? claudeSessionEnded()
      : Executor.settle.canceled("Claude turn canceled.")
  const processFailure = end.kind === "process_failed" ? end.message : undefined
  const credentialFailure =
    projector.credentialFailure() ??
    (processFailure === undefined
      ? undefined
      : claudeReportsLoginRevoked(processFailure)
        ? claudeLoginRevoked()
        : projector.apiErrorStatus() === undefined &&
            claudeProcessFailureRejectsCredential(processFailure)
          ? claudeCredentialRejected()
          : undefined)
  if (credentialFailure)
    return Executor.settle.failed(credentialFailure.message, {
      metadata: {
        refusal: {
          code: credentialFailure.code,
          message: credentialFailure.message,
        },
      },
    })
  if (projector.apiErrorStatus() === CLAUDE_REQUEST_TOO_LARGE_STATUS)
    return refusal(
      EXECUTOR_REQUEST_TOO_LARGE,
      `Claude's request was too large to send: ${claudeFailureSummary(processFailure ?? claudeOutcomeText(projector))}`,
    )
  if (
    processFailure !== undefined &&
    projector.outcome() === undefined &&
    projector.apiErrorStatus() === undefined
  )
    return refusal(
      EXECUTOR_HOST_LOST,
      `The Claude process this session ran in ended (${claudeFailureSummary(processFailure)}), so the session resumes in a new one.`,
    )
  if (processFailure !== undefined)
    return refusal(
      "claude_process_failed",
      `Claude stopped: ${claudeFailureSummary(processFailure)}`,
    )
  const outcome = projector.outcome()
  if (outcome === undefined) return claudeSessionEnded()
  if (outcome.kind === "failed")
    return projector.failedTransiently()
      ? Executor.settle.failedTransiently(claudeFailureSummary(outcome.message))
      : Executor.settle.failed(claudeFailureSummary(outcome.message))
  const body = outcome.text.trim() || CLAUDE_EMPTY_REPLY
  return Executor.settle.succeeded(body, { body })
}

type ClaudeProcess = {
  readonly transport: ProcessorHarnessModelTransportRuntime
  readonly directories: ClaudeCodeDirectories
  readonly outerTools: McpServer | undefined
  readonly release: () => Promise<void>
  readonly runningAsRoot: boolean
  readonly launch: ClaudeLaunch
  readonly holder: { session: ClaudeSession | undefined; generation: number }
  readonly childEnded: Promise<string>
  readonly options: (launched: ClaudeLaunch) => Options
  readonly makePlaces: (
    configuration: ExecutorConfiguration,
    ports: ExecutorPorts,
  ) => ClaudePlaces
  readonly brainTasks: Map<string, ClaudeBrainTask>
  readonly backgroundCalls: Map<string, string>
}

type ClaudeHost = {
  readonly spare: ClaudeSpareProcess
  readonly harness: ClaudeProcess
  readonly claudeSessionId: string
}

const CLAUDE_SYSTEM_PROMPT = {
  type: "custom",
  prompt: CLAUDE_HARNESS_PROMPT,
  snapshot: false,
} as const

const CLAUDE_HELPER_WAIT_INSTRUCTION =
  "While a helper you started with Agent runs, never wait for it with sleep or by polling. Carry on with other work, or end your turn: your Task stays open while a helper runs, and the helper's result wakes you."

function claudeInstructions(
  configuration: ExecutorConfiguration,
): ReadonlyArray<ExecutorPromptPart> {
  return [
    ...(configuration.nativeTools.includes(CLAUDE_CODE_SUBAGENT_TOOL)
      ? [
          {
            id: "claude.helpers",
            text: CLAUDE_HELPER_WAIT_INSTRUCTION,
            change: "told" as const,
          },
        ]
      : []),
    ...outerToolsInstruction(
      configuration.tools,
      (name) => `${OUTER_MCP_TOOL_PREFIX}${name}`,
    ),
  ]
}

function claudeEffortOf(configuration: ExecutorConfiguration) {
  const reasoning = configuration.reasoning
  return reasoning.kind === "set" ? claudeEffort(reasoning.value) : undefined
}

const NOTICE_WRAPPER_OPEN = "<system-reminder>\n"
const NOTICE_WRAPPER_CLOSE = "\n</system-reminder>"

function claudeBackgroundNoticeMessage(
  text: string,
  uuid?: SDKUserMessage["uuid"],
): SDKUserMessage {
  const wrapped =
    text.startsWith(NOTICE_WRAPPER_OPEN) && text.endsWith(NOTICE_WRAPPER_CLOSE)
  const message: SDKUserMessage = {
    type: "user",
    message: {
      role: "user",
      content: wrapped
        ? text.slice(
            NOTICE_WRAPPER_OPEN.length,
            text.length - NOTICE_WRAPPER_CLOSE.length,
          )
        : text,
    },
    parent_tool_use_id: null,
    priority: "next",
    isSynthetic: true,
  }
  if (uuid !== undefined) message.uuid = uuid
  return message
}

function startClaudeProcess(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  directories: ClaudeCodeDirectories,
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    const transport = ports.model
    const serveHttp = transport?.serveHttp
    if (transport === undefined || serveHttp === undefined)
      return yield* refusal(
        "claude_model_egress_unavailable",
        "Claude requires the host model egress endpoint; it never uses ambient Claude credentials.",
      )
    const credential = yield* claudeCredentialRoute(configuration.route)
    const pack = yield* Effect.tryPromise({
      try: () =>
        ports.runtimePacks.resolve({
          packId: CLAUDE_CODE_RUNTIME_PACK_ID,
          entrypoint: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
        }),
      catch: (cause) =>
        refusal(
          "claude_runtime_pack_unavailable",
          `Claude's SDK-shipped runtime is unavailable: ${errorMessage(cause)}`,
        ),
    })
    yield* ensureClaudeCodeDirectories(directories)
    const definitionsConfig = `${directories.config}-native`
    yield* (yield* FileSystem.FileSystem).makeDirectory(definitionsConfig, {
      recursive: true,
    })
    const correlation = makeClaudeToolUseCorrelation()
    const brainTasks = new Map<string, ClaudeBrainTask>()
    const backgroundCalls = new Map<string, string>()
    const deferred = claudeDeferredTools(configuration.tools)
    const standInNames = CLAUDE_STAND_IN_TOOLS.filter((name) =>
      configuration.nativeTools.includes(name),
    )
    const offersToolSearch =
      deferred.size > 0 || standInNames.some(claudeStandInFoundBySearch)
    const holder: ClaudeProcess["holder"] = {
      session: undefined,
      generation: 0,
    }
    const nativeTools = [
      ...configuration.nativeTools,
      ...(offersToolSearch ? [CLAUDE_TOOL_SEARCH_TOOL] : []),
    ]
    const runningAsRoot = dependencies.runningAsRoot()
    const definitionsLaunch = claudeSpareLaunch(runningAsRoot)
    const model = claudeModel(Executor.modelOf(configuration))
    const effort = claudeEffortOf(configuration)
    const definitionsEnvironment = claudeCodeEnvironment({
      directories: { ...directories, config: definitionsConfig },
      modelBaseUrl: "",
      credentialSlot: credential.slot,
      runningAsRoot,
    })
    const standInTools: Promise<ReadonlyArray<ClaudeStandInTool>> =
      standInNames.length === 0
        ? Promise.resolve([])
        : claudeNativeDefinitions({
            key: JSON.stringify({
              version: CLAUDE_AGENT_SDK_VERSION,
              model: model ?? null,
              effort: effort ?? null,
              permissionMode: definitionsLaunch.permissionMode,
              runningAsRoot,
              tools: [...nativeTools].sort(),
            }),
            wanted: standInNames,
            serveLocalHttp: ports.serveLocalHttp,
            query: dependencies.query,
            options: (baseUrl) => {
              const built: Options = {
                pathToClaudeCodeExecutable: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
                env: {
                  ...definitionsEnvironment.env,
                  ...CLAUDE_STAND_IN_ENVIRONMENT,
                  ANTHROPIC_BASE_URL: baseUrl,
                },
                spawnClaudeCodeProcess: (spawnOptions) =>
                  ports.runtimePacks.spawn({
                    grantRef: pack.grantRef,
                    args: spawnOptions.args,
                    env: claudeRuntimePackChildEnvironment(spawnOptions.env),
                    placeholderSlots: definitionsEnvironment.placeholderSlots,
                    signal: spawnOptions.signal,
                    ...(spawnOptions.cwd ? { cwd: spawnOptions.cwd } : {}),
                  }),
                settingSources: [],
                strictMcpConfig: true,
                persistSession: false,
                tools: nativeTools,
                cwd: directories.tmp,
                permissionMode: definitionsLaunch.permissionMode,
                allowDangerouslySkipPermissions:
                  definitionsLaunch.permissionMode === "bypassPermissions",
                systemPrompt: CLAUDE_SYSTEM_PROMPT,
              }
              if (model !== undefined) built.model = model
              if (effort !== undefined) built.effort = effort
              return built
            },
          })
            .then((definitions) =>
              claudeStandInTools(definitions, configuration.hostingPlaces),
            )
            .catch((cause: unknown) => {
              ports.log(
                `claude: Claude Code's own tool definitions could not be read, so Claude has no Bash, Read, Edit or Write: ${errorMessage(cause)}`,
              )
              return []
            })
    const stagedServer = makeClaudeStagedServer({
      spawn: () =>
        ports.runtimePacks.spawn({
          grantRef: pack.grantRef,
          args: ["mcp", "serve"],
          env: claudeRuntimePackChildEnvironment({
            HOME: directories.home,
            TMPDIR: directories.tmp,
            CLAUDE_CODE_TMPDIR: directories.tmp,
            CLAUDE_CONFIG_DIR: `${directories.tmp}/outer-claude-staged/config`,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          cwd: directories.tmp,
        }),
    })
    const makePlaces = (
      sessionConfiguration: ExecutorConfiguration,
      sessionPorts: ExecutorPorts,
    ) =>
      makeClaudePlaces({
        places: sessionPorts.places,
        staged:
          sessionPorts.places === undefined
            ? undefined
            : {
                root: `${directories.tmp}/outer-claude-staged/files`,
                config: `${directories.tmp}/outer-claude-staged/config`,
                server: stagedServer,
              },
        brain: {
          tasks: () => brainTasks,
          stop: async (taskId) => {
            const session = holder.session
            if (session === undefined || session.ended)
              throw new Error(`No task found with ID: ${taskId}`)
            await session.query.stopTask(taskId)
          },
        },
        log: sessionPorts.log,
        usesToolServer: standInNames.some((name) => name !== "TaskStop"),
        folderNames: configuration.workspace.folderNames ?? [],
      })
    const outerTools =
      configuration.tools.length === 0 && standInNames.length === 0
        ? undefined
        : makeOuterMcpBridge(ports.outerMcp, correlation, deferred, {
            tools: () => standInTools,
            handles: (name) => standInNames.some((standIn) => standIn === name),
            call: (name, input, toolCallId, signal) =>
              isClaudeStandIn(name)
                ? (holder.session?.places.call(
                    name,
                    input,
                    toolCallId,
                    signal,
                  ) ??
                  Promise.resolve({
                    content: [
                      {
                        type: "text",
                        text: "Claude's session is not open, so nothing ran.",
                      },
                    ],
                    isError: true,
                  }))
                : Promise.resolve({
                    content: [
                      {
                        type: "text",
                        text: `${name} is not one of Claude's tools here.`,
                      },
                    ],
                    isError: true,
                  }),
          })
    const endpoint = yield* Effect.tryPromise({
      try: () =>
        serveHttp({
          adapterId: "anthropic.messages.http",
          routeId: credential.routeId,
        }),
      catch: (cause) =>
        refusal("claude_model_egress_unavailable", errorMessage(cause)),
    })
    const relay = yield* Effect.tryPromise({
      try: () =>
        serveClaudeModelRelay({
          serveLocalHttp: ports.serveLocalHttp,
          target: endpoint.baseUrl,
          facts: () => holder.session?.facts() ?? Promise.resolve(undefined),
          asked: () => holder.session?.places.startToolServer(),
        }),
      catch: (cause) =>
        refusal("claude_model_egress_unavailable", errorMessage(cause)),
    }).pipe(
      Effect.onError(() =>
        Effect.promise(() => endpoint.close()).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Claude's model endpoint did not close after its setup failed.",
              { cause },
            ),
          ),
        ),
      ),
    )
    const release = async () => {
      stagedServer.close()
      await relay.close()
      await endpoint.close()
      await outerTools?.close()
    }
    const environment = claudeCodeEnvironment({
      directories,
      modelBaseUrl: relay.baseUrl,
      credentialSlot: credential.slot,
      runningAsRoot,
    })
    let reportChildEnded: (reason: string) => void = () => undefined
    const childEnded = new Promise<string>((resolve) => {
      reportChildEnded = resolve
    })
    const options = (launched: ClaudeLaunch): Options => {
      const started = holder.generation
      const built: Options = {
        pathToClaudeCodeExecutable: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
        env: { ...environment.env, ...CLAUDE_STAND_IN_ENVIRONMENT },
        spawnClaudeCodeProcess: (spawnOptions) => {
          const child = ports.runtimePacks.spawn({
            grantRef: pack.grantRef,
            args: spawnOptions.args,
            env: claudeRuntimePackChildEnvironment(spawnOptions.env),
            placeholderSlots: environment.placeholderSlots,
            signal: spawnOptions.signal,
            ...(spawnOptions.cwd ? { cwd: spawnOptions.cwd } : {}),
          })
          child.once("exit", (code, signal) => {
            if (started === holder.generation)
              reportChildEnded(
                `Claude's process ended (${signal ?? code ?? "no exit code"}).`,
              )
          })
          return child
        },
        settingSources: [],
        strictMcpConfig: true,
        tools: [
          ...configuration.nativeTools.filter(
            (name) => !standInNames.some((standIn) => standIn === name),
          ),
          ...(offersToolSearch ? [CLAUDE_TOOL_SEARCH_TOOL] : []),
        ],
        disallowedTools: [...standInNames],
        toolAliases: Object.fromEntries(
          standInNames.flatMap((name) =>
            (name === "TaskStop"
              ? [name, ...CLAUDE_TASK_STOP_ALIASES]
              : [name]
            ).map((alias) => [alias, `${OUTER_MCP_TOOL_PREFIX}${name}`]),
          ),
        ),
        allowDangerouslySkipPermissions:
          launched.permissionMode === "bypassPermissions",
        canUseTool: claudeToolPermission(
          ports,
          () => holder.session?.permissionMode,
        ),
        hooks: {
          PreToolUse: [
            claudePreToolUseHook({
              ports,
              correlation,
              defaultPlace: () => holder.session?.places.defaultPlace(),
              claudeDecides: () =>
                claudeDecidesPermissions(
                  holder.session?.approval ?? configuration.approval,
                ),
            }),
          ],
          PostToolUse: [claudeToolResultHooks({ ports })],
          SessionStart: [
            {
              matcher: "compact",
              hooks: [
                async (input) => {
                  const session = holder.session
                  const turn = session?.live
                  if (
                    input.hook_event_name !== "SessionStart" ||
                    input.source !== "compact" ||
                    session?.compaction.pending !== undefined ||
                    turn?.afterCompaction === undefined
                  )
                    return {}
                  turn.givenBackSinceCompacted = true
                  return {
                    hookSpecificOutput: {
                      hookEventName: "SessionStart",
                      additionalContext: turn.afterCompaction.given
                        .map((given) => given.text)
                        .join("\n\n"),
                    },
                  }
                },
              ],
            },
          ],
          PostCompact: [
            {
              hooks: [
                async (input) => {
                  if (input.hook_event_name !== "PostCompact") return {}
                  const summary = input.compact_summary
                  if (summary.length > 131_072)
                    throw new Error(
                      "Claude's compaction summary exceeds its limit.",
                    )
                  const pending = holder.session?.compaction.pending
                  const turn = holder.session?.live
                  if (pending !== undefined) pending.resolve(summary)
                  else if (turn !== undefined) {
                    turn.emit({
                      type: "executor.compacted",
                      harness: CLAUDE_PROCESSOR_ID,
                      summary,
                      firstKeptEntryId: null,
                      retainedContext: "",
                    })
                    if (turn.givenBackSinceCompacted) {
                      turn.givenBackSinceCompacted = false
                      turn.afterCompaction?.savedInSession()
                    }
                  }
                  return {}
                },
              ],
            },
          ],
        },
        stderr: (data) => {
          const line = data.trim()
          if (line) ports.log(`claude: ${line.slice(0, STDERR_LOG_LIMIT)}`)
        },
        systemPrompt: CLAUDE_SYSTEM_PROMPT,
      }
      if (outerTools !== undefined) {
        built.mcpServers = {
          [OUTER_MCP_SERVER_NAME]: {
            type: "sdk",
            name: OUTER_MCP_SERVER_NAME,
            instance: outerTools,
          },
        }
        built.allowedTools = [`${OUTER_MCP_TOOL_PREFIX}*`]
      }
      return built
    }
    const harness: ClaudeProcess = {
      transport,
      directories,
      outerTools,
      release,
      runningAsRoot,
      launch: claudeLaunch({ approval: configuration.approval, runningAsRoot }),
      holder,
      childEnded,
      options,
      makePlaces,
      brainTasks,
      backgroundCalls,
    }
    return harness
  })
}

function claudeSessionOptions(
  harness: ClaudeProcess,
  configuration: ExecutorConfiguration,
  launched: ClaudeLaunch,
  claude: { readonly sessionId: string; readonly resumes: boolean },
  appendedPromptFile: string,
): Options {
  const options: Options = {
    ...harness.options(launched),
    cwd: configuration.workspace.primaryDir,
    permissionMode: launched.permissionMode,
    systemPrompt: CLAUDE_SYSTEM_PROMPT,
    extraArgs: { "append-system-prompt-file": appendedPromptFile },
  }
  if (configuration.title !== undefined) options.title = configuration.title
  if (configuration.workspace.taskFolder !== undefined)
    options.additionalDirectories = [configuration.workspace.taskFolder]
  if (claude.resumes) options.resume = claude.sessionId
  else options.sessionId = claude.sessionId
  const model = claudeModel(Executor.modelOf(configuration))
  if (model !== undefined) options.model = model
  const effort = claudeEffortOf(configuration)
  if (effort !== undefined) options.effort = effort
  return options
}

function claudeClaimOptions(
  configuration: ExecutorConfiguration,
  launched: ClaudeLaunch,
): ClaimOptions {
  const options: ClaimOptions = {
    cwd: configuration.workspace.primaryDir,
    permissionMode: launched.permissionMode,
    appendSystemPrompt: configuration.systemPrompt,
  }
  if (configuration.title !== undefined) options.title = configuration.title
  if (configuration.workspace.taskFolder !== undefined)
    options.additionalDirectories = [configuration.workspace.taskFolder]
  const model = claudeModel(Executor.modelOf(configuration))
  if (model !== undefined) options.model = model
  const effort = claudeEffortOf(configuration)
  if (effort !== undefined) options.settings = { effortLevel: effort }
  return options
}

function startClaudeQuery(
  harness: ClaudeProcess,
  configuration: ExecutorConfiguration,
  launched: ClaudeLaunch,
  claude: { readonly sessionId: string; readonly resumes: boolean },
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    const appendedPromptFile = (yield* Path.Path).join(
      harness.directories.config,
      `outer-prompt-${claude.sessionId}.md`,
    )
    yield* (yield* FileSystem.FileSystem).writeFileString(
      appendedPromptFile,
      configuration.systemPrompt,
    )
    const options = claudeSessionOptions(
      harness,
      configuration,
      launched,
      claude,
      appendedPromptFile,
    )
    const input = makeClaudeInput()
    return yield* Effect.try({
      try: () => ({
        input,
        query: dependencies.query({ prompt: input.messages, options }),
      }),
      catch: (cause) => new ClaudeOpenFailure({ message: errorMessage(cause) }),
    })
  })
}

function followClaude(harness: ClaudeProcess, session: ClaudeSession) {
  const started = harness.holder.generation
  session.drained = readClaudeFrames(
    session,
    session.query,
    () => started === harness.holder.generation,
  )
  return Effect.tryPromise({
    try: () => session.query.initializationResult(),
    catch: (cause) =>
      new ClaudeOpenFailure({
        message: `Claude did not start: ${errorMessage(cause)}`,
      }),
  }).pipe(
    Effect.andThen(
      harness.outerTools === undefined
        ? Effect.void
        : requireOuterTools(session.query),
    ),
  )
}

const OUTER_TOOLS_STATUS_CHECKS = 400

function requireOuterTools(query: ClaudeQuerySession) {
  return Effect.tryPromise({
    try: () => query.mcpServerStatus(),
    catch: (cause) =>
      new ClaudeOpenFailure({
        message: `Claude could not say whether it reached Outer's tools: ${errorMessage(cause)}`,
      }),
  }).pipe(
    Effect.repeat({
      while: (servers) => {
        const outer = servers.find(
          (server) => server.name === OUTER_MCP_SERVER_NAME,
        )
        return outer === undefined || outer.status === "pending"
      },
      schedule: Schedule.spaced("50 millis"),
      times: OUTER_TOOLS_STATUS_CHECKS,
    }),
    Effect.flatMap((servers) => {
      const outer = servers.find(
        (server) => server.name === OUTER_MCP_SERVER_NAME,
      )
      return outer?.status === "connected"
        ? Effect.void
        : Effect.fail(
            new ClaudeOpenFailure({
              message: `Claude could not reach Outer's tools through the runner's MCP server (${outer?.status ?? "not configured"}${outer?.error === undefined ? "" : `: ${outer.error}`}), so the session does not start without them.`,
            }),
          )
    }),
  )
}

function relaunchClaude(
  harness: ClaudeProcess,
  session: ClaudeSession,
  configuration: ExecutorConfiguration,
  launched: ClaudeLaunch,
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    harness.holder.generation += 1
    session.input.close()
    session.query.close()
    yield* Effect.promise(async () => {
      await session.drained
      await harness.outerTools?.close()
    })
    const { resumes } = yield* claudeSavedSession({
      configDir: harness.directories.config,
      claudeSessionId: session.claudeSessionId,
    })
    const restarted = yield* startClaudeQuery(
      harness,
      configuration,
      launched,
      { sessionId: session.claudeSessionId, resumes },
      dependencies,
    )
    session.query = restarted.query
    session.input = restarted.input
    session.resumedSaved = resumes
    session.launch = launched
    session.permissionMode = launched.permissionMode
    yield* followClaude(harness, session)
  }).pipe(
    Effect.catch((cause) => {
      session.ended = true
      return Effect.fail(
        refusal(
          "claude_process_failed",
          `Claude did not start again under the new permission choice: ${claudeFailureSummary(errorMessage(cause))}`,
        ),
      )
    }),
    Effect.provide(claudeExecutorLayer),
  )
}

const CLAUDE_PLACE_FACTS = "claude-place-facts"

const ClaudePlaceFactsRecordSchema = Schema.fromJsonString(
  ClaudePlaceFactsSchema,
)

function keptClaudePlaceFacts(
  configuration: ExecutorConfiguration,
  live: () => Promise<ClaudePlaceFacts>,
) {
  let facts: Promise<ClaudePlaceFacts> | undefined
  const kept = Executor.harnessSession
    .saved(configuration, CLAUDE_PLACE_FACTS)
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ClaudePlaceFactsRecordSchema)),
      Effect.option,
    )
  const learned = Effect.promise(live).pipe(
    Effect.tap((found) =>
      Schema.encodeEffect(ClaudePlaceFactsRecordSchema)(found).pipe(
        Effect.flatMap((record) =>
          Executor.harnessSession.save(
            configuration,
            CLAUDE_PLACE_FACTS,
            record,
          ),
        ),
        Effect.ignore,
      ),
    ),
  )
  return () => {
    facts ??= Effect.runPromise(
      (configuration.systemPromptKept === true
        ? kept.pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => learned,
                onSome: (found) => Effect.succeed(found),
              }),
            ),
          )
        : learned
      ).pipe(Effect.provide(claudeExecutorLayer)),
    )
    facts.catch(() => {
      facts = undefined
    })
    return facts
  }
}

function makeClaudeSession(input: {
  readonly harness: ClaudeProcess
  readonly configuration: ExecutorConfiguration
  readonly ports: ExecutorPorts
  readonly transport: ProcessorHarnessModelTransportRuntime
  readonly started: {
    readonly query: ClaudeQuerySession
    readonly input: ClaudeInput
  }
  readonly claudeSessionId: string
  readonly resumedSaved: boolean
  readonly launch: ClaudeLaunch
  readonly permissionMode: PermissionMode
  readonly release: () => Promise<void>
  readonly dependencies: ClaudeExecutorDependencies
}) {
  const places = input.harness.makePlaces(input.configuration, input.ports)
  const session: ClaudeSession = {
    drained: Promise.resolve(),
    compaction: {},
    query: input.started.query,
    input: input.started.input,
    ports: input.ports,
    transport: input.transport,
    claudeSessionId: input.claudeSessionId,
    configDir: input.harness.directories.config,
    primaryDir: input.configuration.workspace.primaryDir,
    transcriptToolName: claudeTranscriptToolName,
    release: input.release,
    forget: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fresh = yield* (yield* Crypto.Crypto).randomUUIDv4
          yield* Executor.harnessSession.save(
            input.configuration,
            CLAUDE_PROCESSOR_ID,
            fresh,
          )
        }).pipe(Effect.provide(claudeExecutorLayer)),
      ),
    childEnded: input.harness.childEnded,
    live: undefined,
    ended: false,
    resumedSaved: input.resumedSaved,
    launch: input.launch,
    relaunch: (launched) =>
      relaunchClaude(
        input.harness,
        session,
        input.configuration,
        launched,
        input.dependencies,
      ),
    permissionMode: input.permissionMode,
    approval: input.configuration.approval,
    runningAsRoot: input.harness.runningAsRoot,
    places,
    facts: keptClaudePlaceFacts(input.configuration, places.facts),
    brainTasks: input.harness.brainTasks,
    backgroundCalls: input.harness.backgroundCalls,
    idle: true,
    querying: false,
    ownTurnAsked: false,
  }
  input.harness.holder.session = session
  return session
}

function openClaudeSession(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  dependencies: ClaudeExecutorDependencies,
  mustResume: boolean,
) {
  return Effect.gen(function* () {
    const directories = yield* claudeCodeDirectories(
      configuration.workspace.processorDir,
    )
    const saved = yield* Executor.harnessSession
      .saved(configuration, CLAUDE_PROCESSOR_ID)
      .pipe(Effect.option)
    const claudeSessionId = Option.isSome(saved)
      ? saved.value
      : yield* claudeSessionIdFor(configuration.sessionId)
    const { found, resumes } = yield* claudeSavedSession({
      configDir: directories.config,
      claudeSessionId,
    })
    if (mustResume && !found)
      return yield* Executor.cannotResume(
        `Claude's session for ${configuration.sessionId} is gone, so it cannot pick up where it left off.`,
      )
    const harness = yield* startClaudeProcess(
      configuration,
      ports,
      directories,
      dependencies,
    )
    const started = yield* startClaudeQuery(
      harness,
      configuration,
      harness.launch,
      { sessionId: claudeSessionId, resumes },
      dependencies,
    ).pipe(
      Effect.onError(() =>
        Effect.promise(harness.release).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Claude's harness was not released after its start failed.",
              { cause },
            ),
          ),
        ),
      ),
    )
    const session = makeClaudeSession({
      harness,
      configuration,
      ports,
      transport: harness.transport,
      started,
      claudeSessionId,
      resumedSaved: resumes,
      launch: harness.launch,
      permissionMode: harness.launch.permissionMode,
      release: harness.release,
      dependencies,
    })
    yield* followClaude(harness, session).pipe(
      Effect.onError(() =>
        Effect.promise(() => closeClaude(session)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Claude did not close after its session failed to open.",
              { cause },
            ),
          ),
        ),
      ),
    )
    return session
  })
}

function claudeHostKey(
  configuration: ExecutorConfiguration,
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    const runningAsRoot = dependencies.runningAsRoot()
    const digest = yield* (yield* Crypto.Crypto).digest(
      "SHA-256",
      canonicalJsonBytes({
        version: CLAUDE_AGENT_SDK_VERSION,
        executorClass: configuration.executorClass,
        processorDir: configuration.workspace.processorDir,
        route: configuration.route ?? null,
        model: configuration.model?.id ?? null,
        reasoning: configuration.reasoning,
        tools: configuration.tools,
        nativeTools: configuration.nativeTools,
        runningAsRoot,
      }),
    )
    return `${CLAUDE_PROCESSOR_ID}:${Hex.encode(digest)}`
  })
}

function startClaudeHost(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    const harness = yield* startClaudeProcess(
      configuration,
      ports,
      yield* claudeCodeDirectories(configuration.workspace.processorDir),
      dependencies,
    )
    const claudeSessionId = yield* claudeSessionIdFor(configuration.sessionId)
    const spare = yield* Effect.tryPromise({
      try: () =>
        dependencies.prewarm({
          options: {
            ...harness.options(claudeSpareLaunch(harness.runningAsRoot)),
            sessionId: claudeSessionId,
          },
        }),
      catch: (cause) =>
        new ClaudeOpenFailure({
          message: `Claude did not start ahead of its session: ${errorMessage(cause)}`,
        }),
    }).pipe(
      Effect.onError(() =>
        Effect.promise(harness.release).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Claude's harness was not released after its start failed.",
              { cause },
            ),
          ),
        ),
      ),
    )
    const host: ClaudeHost = { spare, harness, claudeSessionId }
    return host
  })
}

function claimClaudeHost(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  host: ClaudeHost,
  dependencies: ClaudeExecutorDependencies,
) {
  return Effect.gen(function* () {
    const transport = ports.model
    if (transport === undefined)
      return yield* refusal(
        "claude_model_egress_unavailable",
        "Claude requires the host model egress endpoint; it never uses ambient Claude credentials.",
      )
    const launched = claudeLaunch({
      approval: configuration.approval,
      runningAsRoot: host.harness.runningAsRoot,
    })
    const options = claudeClaimOptions(configuration, launched)
    const input = makeClaudeInput()
    const query = yield* Effect.try({
      try: () => host.spare.claim({ prompt: input.messages, options }),
      catch: (cause) => new ClaudeOpenFailure({ message: errorMessage(cause) }),
    })
    const refused = yield* Effect.promise(() =>
      host.spare.claimed.then(
        () => undefined,
        (cause: unknown) => errorMessage(cause),
      ),
    )
    if (refused !== undefined) {
      input.close()
      host.spare.close()
      ports.log(
        `claude: the started process could not take this session (${claudeFailureSummary(refused)}), so Claude starts again for it.`,
      )
      return yield* openClaudeSession(configuration, ports, dependencies, false)
    }
    yield* Executor.harnessSession.save(
      configuration,
      CLAUDE_PROCESSOR_ID,
      host.claudeSessionId,
    )
    const session = makeClaudeSession({
      harness: host.harness,
      configuration,
      ports,
      transport,
      started: { query, input },
      claudeSessionId: host.claudeSessionId,
      resumedSaved: false,
      launch: claudeSpareLaunch(host.harness.runningAsRoot),
      permissionMode: launched.permissionMode,
      release: async () => undefined,
      dependencies,
    })
    yield* followClaude(host.harness, session).pipe(
      Effect.onError(() =>
        Effect.promise(() => closeClaude(session)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Claude did not close after its session failed to open.",
              { cause },
            ),
          ),
        ),
      ),
    )
    return session
  })
}

function runClaudeTurn(
  session: ClaudeSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  return Effect.gen(function* () {
    if (session.ended) return yield* claudeSessionEnded()
    session.approval = input.approval
    void session.facts().catch(() => undefined)
    const wanted = claudeLaunch({
      approval: input.approval,
      runningAsRoot: session.runningAsRoot,
    })
    if (claudeRelaunches(session.launch, wanted))
      yield* session.relaunch(wanted)
    else if (wanted.permissionMode !== session.permissionMode) {
      yield* Effect.tryPromise(() =>
        session.query.setPermissionMode(wanted.permissionMode),
      ).pipe(Effect.orDie)
      session.permissionMode = wanted.permissionMode
    }
    const images = yield* claudeImageBlocks(input.files ?? [], session)
    const uuidBase = yield* claudeTurnMessageUuidBase({
      claudeSessionId: session.claudeSessionId,
      turnId: input.turnId,
    })
    const heldBefore = session.resumedSaved
      ? yield* claudeSessionTurnMessagesHeld({
          configDir: session.configDir,
          claudeSessionId: session.claudeSessionId,
          uuidBase,
        }).pipe(Effect.orElseSucceed(() => 0))
      : 0
    session.resumedSaved = false
    let toolResults: Promise<void> = Promise.resolve()
    const projector = makeClaudeTranscriptProjector({
      emitter: Executor.turn.programmaticEmitter.create({
        state: Executor.turn.streamState.create({
          turnID: input.turnId,
          existingMessages: input.history ?? [],
          prompt: input.text,
          promptParts: input.parts,
          transcriptPromptParts: input.transcript.promptParts,
          threadPrompt: input.transcript.threadPrompt,
          toolDescriptors: input.transcript.toolDescriptors,
        }),
        emitStreamEvent: emit,
      }),
      onModelTurn: () => {
        session.transport.beginModelTurn()
      },
      onUsage: (usage) => session.transport.recordModelUsage(usage),
      onToolCallEnded: (toolCallId) => {
        toolResults = toolResults
          .then(() => session.ports.recordNativeToolResult({ toolCallId }))
          .catch((cause) =>
            session.ports.log(
              `claude: the result of ${toolCallId} could not be recorded: ${errorMessage(cause)}`,
            ),
          )
      },
      transcriptToolName: session.transcriptToolName,
    })
    let resolveEnded: (ending: ClaudeTurnEnd) => void = () => undefined
    const turn: ClaudeTurn = {
      emit,
      uuidBase,
      heldBefore,
      pushed: new Set(),
      steers: new Map(),
      projector,
      ended: new Promise<ClaudeTurnEnd>((resolve) => {
        resolveEnded = resolve
      }),
      end: (ending) => {
        clearTimeout(turn.quietHold)
        turn.quietHold = undefined
        if (session.live === turn) session.live = undefined
        if (!turn.canceled) answerSteers(turn, [...turn.steers.keys()], true)
        resolveEnded(ending)
      },
      afterCompaction: input.afterCompaction,
      handingOver: new Set(),
      owedNotices: new Set(),
      noticed: new Set(),
      givenBackSinceCompacted: false,
      canceled: false,
      waitsForIdle: false,
      quietHold: undefined,
    }
    session.live = turn
    session.ownTurnAsked = false
    if (input.wake?.asked !== true)
      void pushUserMessage(session, turn, {
        text: input.text,
        images,
      }).pushed.then((taken) => {
        if (!taken) turn.end({ kind: "canceled" })
      })
    input.wake?.release()
    const ending = yield* Effect.promise(() => turn.ended)
    const inBackground = new Set(session.backgroundCalls.values())
    session.places.endTurn(
      (toolCallId) => inBackground.has(toolCallId),
      turn.canceled,
    )
    projector.finish()
    yield* Effect.promise(() => toolResults)
    const result = claudeTurnResult(session, ending, projector)
    if (result instanceof ExecutorRefusal) return yield* result
    return result
  })
}

async function steerClaude(session: ClaudeSession, steer: ExecutorSteer) {
  const turn = session.live
  if (turn === undefined || turn.canceled) return false
  const images = await Effect.runPromise(
    claudeImageBlocks(steer.files ?? [], session).pipe(
      Effect.provide(claudeExecutorLayer),
    ),
  )
  if (session.live !== turn || turn.canceled) return false
  const { uuid, pushed } = pushUserMessage(session, turn, {
    text: steer.text,
    images,
    steer: {
      byPerson: steer.byPerson,
      backgroundNotice: steer.backgroundNotice === true,
    },
  })
  const taken = new Promise<boolean>((answer) => {
    turn.steers.set(uuid, answer)
  })
  if (!(await pushed)) {
    answerSteers(turn, [uuid], false)
    return taken
  }
  if (steer.wakeForegroundCommand === true) void session.places.handOverAll()
  return taken
}

async function interruptClaude(session: ClaudeSession) {
  const turn = session.live
  if (turn === undefined) return
  await cancelClaudeTurn(session, turn)
  if (turn.projector.outcome() !== undefined) turn.end({ kind: "canceled" })
  await turn.ended
  answerSteers(turn, [...turn.steers.keys()], true)
}

async function stopClaudeCompaction(session: ClaudeSession) {
  const pending = session.compaction.pending
  if (pending === undefined || session.live !== undefined) return
  session.compaction.pending = undefined
  session.input.withdraw()
  await session.query.interrupt({ cancelQueued: true }).catch(() => {
    session.query.close()
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      while (!session.ended && (session.querying || !session.idle))
        yield* Effect.sleep(CLAUDE_STOPPED_POLL)
    }).pipe(Effect.timeoutOption(CLAUDE_COMPACTION_STOPPED_WITHIN)),
  )
  pending.reject(
    new Error(
      "Claude's compaction between turns was stopped, so the turn that arrived runs now.",
    ),
  )
}

async function closeClaude(session: ClaudeSession) {
  session.ended = true
  session.input.close()
  session.query.close()
  await session.drained
  await session.release()
}

export function makeClaudeExecutor(
  dependencies: ClaudeExecutorDependencies = defaultDependencies,
) {
  const start =
    (resume: boolean) =>
    (
      configuration: ExecutorConfiguration,
      ports: ExecutorPorts,
      host: ClaudeHost | undefined,
    ) =>
      Effect.runPromise(
        (host === undefined || resume
          ? openClaudeSession(configuration, ports, dependencies, resume)
          : claimClaudeHost(configuration, ports, host, dependencies)
        ).pipe(Effect.provide(claudeExecutorLayer)),
      )
  return Executor.make<ClaudeSession, ClaudeHost>({
    modelEndpointAdapters: [anthropicModelEndpointAdapter],
    id: CLAUDE_PROCESSOR_ID,
    name: "Claude",
    description:
      "Runs Claude through the Claude Agent SDK and its SDK-shipped runtime.",
    version: CLAUDE_AGENT_SDK_VERSION,
    startsBeforePrompt: true,
    instructions: claudeInstructions,
    holdsBackgroundWork: (session) => session.brainTasks.size > 0,
    host: {
      holds: "one",
      key: (configuration) =>
        Effect.runPromise(
          claudeHostKey(configuration, dependencies).pipe(
            Effect.provide(claudeExecutorLayer),
          ),
        ),
      start: (configuration, ports) =>
        Effect.runPromise(
          startClaudeHost(configuration, ports, dependencies).pipe(
            Effect.provide(claudeExecutorLayer),
          ),
        ),
      stop: async (host) => {
        host.spare.close()
        await host.harness.release()
      },
      ended: (host) => host.harness.childEnded,
    },
    forget: (session) => session.forget(),
    stopCompacting: stopClaudeCompaction,
    compact: (session) =>
      Effect.runPromise(
        Effect.gen(function* () {
          if (session.ended || session.live !== undefined)
            return yield* claudeSessionEnded()
          const completed = new Promise<string>((resolve, reject) => {
            session.compaction.pending = { resolve, reject }
          })
          yield* Effect.promise(() =>
            session.input.push({
              type: "user",
              session_id: session.claudeSessionId,
              parent_tool_use_id: null,
              message: { role: "user", content: "/compact" },
            }),
          )
          const summary = yield* Effect.tryPromise({
            try: () => completed,
            catch: (cause) =>
              cause instanceof Error ? cause : new Error(String(cause)),
          })
          return { summary, firstKeptEntryId: null, retainedContext: "" }
        }).pipe(
          Effect.timeout("120 seconds"),
          Effect.tapError(() =>
            Effect.promise(() => stopClaudeCompaction(session)),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              session.compaction.pending = undefined
            }),
          ),
        ),
      ),
    open: start(false),
    resume: start(true),
    holdsTurn: (session, turnId) =>
      Effect.runPromise(
        claudeSessionHoldsTurn(session, turnId).pipe(
          Effect.provide(claudeExecutorLayer),
        ),
      ),
    finishedTurn: (session, turnId) =>
      Effect.runPromise(
        claudeSessionFinishedTurn(session, turnId).pipe(
          Effect.provide(claudeExecutorLayer),
        ),
      ),
    turn: (session, input, emit) =>
      Effect.runPromise(
        runClaudeTurn(session, input, emit).pipe(
          Effect.provide(claudeExecutorLayer),
          Effect.catchCause((cause) => {
            const failure = Cause.squash(cause)
            return failure instanceof ExecutorRefusal
              ? Effect.fail(failure)
              : Effect.succeed(
                  Executor.settle.failed(
                    `Claude turn failed: ${claudeFailureSummary(errorMessage(failure))}`,
                  ),
                )
          }),
        ),
      ),
    steer: steerClaude,
    interrupt: interruptClaude,
    close: closeClaude,
    ended: (session) => session.childEnded,
    llm: (input) => openClaudeLlmSession(input, dependencies),
  })
}

export const claudeExecutor = makeClaudeExecutor()

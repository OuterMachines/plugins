import type { ClaudeSdkFrame } from "#outer-plugin-claude/claude-sdk-frame"
import { claudeTranscriptToolName } from "#outer-plugin-claude/claude-tools"
import type { ProcessorModelTransportUsage } from "@outer/processor"
import { Executor, ExecutorRefusal } from "@outer/processor/executor"
import { HARNESS_RECONNECT_REQUIRED_REFUSAL_CODE } from "@outer/processor/harness-runtime"
import { Option, Predicate, Schema } from "effect"

type ClaudeTurnEmitter = ReturnType<
  typeof Executor.turn.programmaticEmitter.create
>
export type { ClaudeSdkFrame } from "#outer-plugin-claude/claude-sdk-frame"

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecordSchema)
type ToolArgs = Schema.Schema.Type<typeof JsonRecordSchema>

const AssistantBlockSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("thinking"), thinking: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool_use"),
    id: Schema.String,
    name: Schema.String,
    input: Schema.Unknown,
  }),
])
const decodeAssistantBlock = Schema.decodeUnknownOption(AssistantBlockSchema)

const ToolResultContentPartSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("image"),
    source: Schema.Struct({
      data: Schema.String,
      media_type: Schema.String,
    }),
  }),
])
const decodeToolResultContentPart = Schema.decodeUnknownOption(
  ToolResultContentPartSchema,
)

const ToolResultBlockSchema = Schema.Struct({
  type: Schema.Literal("tool_result"),
  tool_use_id: Schema.String,
  content: Schema.optional(
    Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]),
  ),
  is_error: Schema.optional(Schema.Boolean),
})
const decodeToolResultBlock = Schema.decodeUnknownOption(ToolResultBlockSchema)

const TokenCountSchema = Schema.optional(Schema.NullOr(Schema.Number))
const AnthropicUsageSchema = Schema.Struct({
  input_tokens: TokenCountSchema,
  output_tokens: TokenCountSchema,
  cache_read_input_tokens: TokenCountSchema,
  cache_creation_input_tokens: TokenCountSchema,
})
const decodeAnthropicUsage = Schema.decodeUnknownOption(AnthropicUsageSchema)

const UserMessageUuidsSchema = Schema.Struct({
  user_message_uuid: Schema.optional(Schema.String),
  user_message_uuids: Schema.optional(Schema.Array(Schema.String)),
})
const decodeUserMessageUuids = Schema.decodeUnknownOption(
  UserMessageUuidsSchema,
)

const CommandTakenSchema = Schema.Struct({
  type: Schema.Literal("command_lifecycle"),
  command_uuid: Schema.String,
  state: Schema.Literals(["started", "completed"]),
})
const decodeCommandTaken = Schema.decodeUnknownOption(CommandTakenSchema)

const ClaudeSdkMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.String,
    session_id: Schema.optional(Schema.String),
    tool_use_id: Schema.optional(Schema.String),
    tasks: Schema.optional(
      Schema.Array(
        Schema.Struct({ task_type: Schema.optional(Schema.String) }),
      ),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("assistant"),
    session_id: Schema.optional(Schema.String),
    parent_tool_use_id: Schema.NullOr(Schema.String),
    error: Schema.optional(Schema.String),
    message: Schema.Struct({
      id: Schema.String,
      content: Schema.Array(Schema.Unknown),
      usage: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("user"),
    parent_tool_use_id: Schema.NullOr(Schema.String),
    message: Schema.Struct({
      content: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]),
    }),
    tool_use_result: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.String,
    session_id: Schema.optional(Schema.String),
    is_error: Schema.optional(Schema.Boolean),
    result: Schema.optional(Schema.String),
    errors: Schema.optional(Schema.Array(Schema.String)),
    api_error_status: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
])
const decodeClaudeSdkMessage = Schema.decodeUnknownOption(
  ClaudeSdkMessageSchema,
)

const CLAUDE_HELPER_TASK_TYPE = "local_agent"

export const claudeSessionWentIdle = Schema.is(
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literal("session_state_changed"),
    state: Schema.Literal("idle"),
  }),
)

const SteppedAsideToolResultSchema = Schema.Union([
  Schema.Struct({ detachedToolCall: Schema.Literal(true) }),
  Schema.Struct({ backgroundTaskId: Schema.String }),
])
const toolStillRunning = Schema.is(SteppedAsideToolResultSchema)

const ResultMessageSchema = Schema.Struct({
  type: Schema.Literal("result"),
  subtype: Schema.String,
})
const decodeResultMessage = Schema.decodeUnknownOption(ResultMessageSchema)

export function claudeResultSubtype(
  message: ClaudeSdkFrame,
): string | undefined {
  return Option.getOrUndefined(decodeResultMessage(message))?.subtype
}

const CREDENTIAL_FAILURES: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "cloud_credential_error",
])
const CREDENTIAL_REJECTION_STATUSES: ReadonlySet<number> = new Set([401, 403])
const TRANSIENT_API_ERRORS: ReadonlySet<string> = new Set([
  "rate_limit",
  "overloaded",
  "server_error",
])
const INTERRUPTED_TOOL_RESULT =
  "Claude stopped before this tool call returned a result."

export function claudeCredentialRejected() {
  return new ExecutorRefusal({
    code: "claude_credential_rejected",
    message:
      "Claude rejected the credential in custody. Reauthorize Claude with a new `claude setup-token` token or Anthropic API key.",
  })
}

const CLAUDE_LOGIN_REVOKED_TEXT = "Failed to authenticate: OAuth token revoked"

export function claudeReportsLoginRevoked(text: string) {
  return text.includes(CLAUDE_LOGIN_REVOKED_TEXT)
}

export function claudeLoginRevoked() {
  return new ExecutorRefusal({
    code: HARNESS_RECONNECT_REQUIRED_REFUSAL_CODE,
    message:
      "Reconnect Claude: Claude's sign-in was revoked. Sign in to Claude again, then retry.",
  })
}

export type ClaudeTurnOutcome =
  | { readonly kind: "succeeded"; readonly text: string }
  | { readonly kind: "failed"; readonly message: string }

export interface ClaudeTranscriptProjector {
  handle(message: ClaudeSdkFrame): void
  finish(): void
  sessionId(): string | undefined
  consumedUserMessages(): ReadonlySet<string>
  helpersRunning(): boolean
  helperRan(): boolean
  outcome(): ClaudeTurnOutcome | undefined
  credentialFailure(): ExecutorRefusal | undefined
  apiErrorStatus(): number | undefined
  failedTransiently(): boolean
}

type PendingToolCall = {
  readonly toolName: string
  readonly args: ToolArgs
  readonly contentIndex: number
}

function tokenCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

export function claudeAssistantModelUsage(
  value: ClaudeSdkFrame,
): ProcessorModelTransportUsage | undefined {
  return Option.match(decodeAnthropicUsage(value), {
    onNone: () => undefined,
    onSome: (usage) => {
      const input = tokenCount(usage.input_tokens)
      const output = tokenCount(usage.output_tokens)
      const cacheRead = tokenCount(usage.cache_read_input_tokens)
      const cacheWrite = tokenCount(usage.cache_creation_input_tokens)
      return {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: input + output + cacheRead + cacheWrite,
      }
    },
  })
}

function toolArgs(value: ClaudeSdkFrame): ToolArgs {
  return Option.getOrElse(decodeJsonRecord(value), () => ({}))
}

type ToolResultContentPart =
  | { readonly type: "input_text"; readonly text: string }
  | {
      readonly type: "input_image"
      readonly imageUrl: string
      readonly mime: string
    }

function toolResultContent(
  content: string | ReadonlyArray<ClaudeSdkFrame> | undefined,
): ReadonlyArray<ToolResultContentPart> {
  if (content === undefined) return []
  if (Predicate.isString(content))
    return [{ type: "input_text", text: content }]
  return content.flatMap(
    (part): ReadonlyArray<ToolResultContentPart> =>
      Option.match(decodeToolResultContentPart(part), {
        onNone: () => [],
        onSome: (decoded) =>
          decoded.type === "text"
            ? [{ type: "input_text", text: decoded.text }]
            : [
                {
                  type: "input_image",
                  imageUrl: `data:${decoded.source.media_type};base64,${decoded.source.data}`,
                  mime: decoded.source.media_type,
                },
              ],
      }),
  )
}

export function claudeFrameUserMessageUuids(
  message: ClaudeSdkFrame,
): ReadonlyArray<string> {
  return Option.match(decodeUserMessageUuids(message), {
    onNone: () => [],
    onSome: (decoded) => [
      ...(decoded.user_message_uuids ?? []),
      ...(decoded.user_message_uuid ? [decoded.user_message_uuid] : []),
    ],
  })
}

function failureText(errors: ReadonlyArray<string> | undefined) {
  return (errors ?? [])
    .map((error) => error.trim())
    .filter(Boolean)
    .join("\n")
}

export function makeClaudeTranscriptProjector(input: {
  readonly emitter: ClaudeTurnEmitter
  readonly onModelTurn: () => void
  readonly onUsage: (usage: ProcessorModelTransportUsage) => void
  readonly onToolCallEnded: (toolCallId: string) => void
  readonly transcriptToolName?: (claudeToolName: string) => string
}): ClaudeTranscriptProjector {
  const transcriptToolName =
    input.transcriptToolName ?? claudeTranscriptToolName
  let nextContentIndex = 0
  let currentMessageId: string | undefined
  let currentMessageUsage: ProcessorModelTransportUsage | undefined
  let sessionId: string | undefined
  let outcome: ClaudeTurnOutcome | undefined
  let credentialFailure: ExecutorRefusal | undefined
  let apiErrorStatus: number | undefined
  let lastApiError: string | undefined
  const consumed = new Set<string>()
  const pendingTools = new Map<string, PendingToolCall>()
  const stillRunningToolCalls = new Set<string>()
  let helpersRunning = false
  let helperRan = false

  const closeAssistantMessage = () => {
    if (currentMessageId === undefined) return
    if (currentMessageUsage) input.onUsage(currentMessageUsage)
    input.emitter.completeAssistantMessage()
    currentMessageId = undefined
    currentMessageUsage = undefined
  }

  const openAssistantMessage = (messageId: string) => {
    if (currentMessageId === messageId) return
    closeAssistantMessage()
    input.onModelTurn()
    currentMessageId = messageId
    nextContentIndex = 0
  }

  const handleAssistantBlock = (block: ClaudeSdkFrame) =>
    Option.match(decodeAssistantBlock(block), {
      onNone: () => undefined,
      onSome: (decoded) => {
        const contentIndex = nextContentIndex
        nextContentIndex += 1
        if (decoded.type === "text") {
          input.emitter.beginTextPart({ contentIndex })
          input.emitter.appendTextDelta({ contentIndex, delta: decoded.text })
          input.emitter.completeTextPart({
            contentIndex,
            content: decoded.text,
          })
          return
        }
        if (decoded.type === "thinking") {
          input.emitter.beginReasoningPart({ contentIndex })
          input.emitter.appendReasoningDelta({
            contentIndex,
            delta: decoded.thinking,
          })
          input.emitter.completeReasoningPart({
            contentIndex,
            content: decoded.thinking,
          })
          return
        }
        const pending = {
          toolName: transcriptToolName(decoded.name),
          args: toolArgs(decoded.input),
          contentIndex,
        }
        pendingTools.set(decoded.id, pending)
        input.emitter.beginToolCall({
          toolCallID: decoded.id,
          toolName: pending.toolName,
          args: pending.args,
          contentIndex,
        })
      },
    })

  const completeToolCall = (
    result: Schema.Schema.Type<typeof ToolResultBlockSchema>,
  ) => {
    const pending = pendingTools.get(result.tool_use_id)
    if (!pending) return
    pendingTools.delete(result.tool_use_id)
    input.emitter.completeToolCall({
      toolCallID: result.tool_use_id,
      toolName: pending.toolName,
      args: pending.args,
      contentIndex: pending.contentIndex,
      result: {
        content: toolResultContent(result.content),
        details: {},
      },
      isError: result.is_error === true,
    })
  }

  return {
    handle(raw) {
      const taken = decodeCommandTaken(raw)
      if (Option.isSome(taken)) {
        consumed.add(taken.value.command_uuid)
        return
      }
      const decoded = decodeClaudeSdkMessage(raw)
      if (Option.isNone(decoded)) return
      const message = decoded.value
      if (message.type !== "user")
        for (const uuid of claudeFrameUserMessageUuids(raw)) consumed.add(uuid)
      if (message.type === "system") {
        if (message.subtype === "init" && message.session_id)
          sessionId = message.session_id
        if (message.subtype === "background_tasks_changed")
          helpersRunning = (message.tasks ?? []).some(
            (task) => task.task_type === CLAUDE_HELPER_TASK_TYPE,
          )
        helperRan = helperRan || helpersRunning
        if (message.subtype === "task_notification" && message.tool_use_id) {
          stillRunningToolCalls.delete(message.tool_use_id)
          input.onToolCallEnded(message.tool_use_id)
        }
        return
      }
      if (message.type === "assistant") {
        sessionId = message.session_id ?? sessionId
        if (message.error && CREDENTIAL_FAILURES.has(message.error))
          credentialFailure = message.message.content.some((block) =>
            Option.exists(
              decodeAssistantBlock(block),
              (decoded) =>
                decoded.type === "text" &&
                claudeReportsLoginRevoked(decoded.text),
            ),
          )
            ? claudeLoginRevoked()
            : (credentialFailure ?? claudeCredentialRejected())
        if (message.parent_tool_use_id !== null) return
        lastApiError = message.error
        openAssistantMessage(message.message.id)
        currentMessageUsage =
          claudeAssistantModelUsage(message.message.usage) ??
          currentMessageUsage
        for (const block of message.message.content) handleAssistantBlock(block)
        return
      }
      if (message.type === "user") {
        const content = message.message.content
        if (Predicate.isString(content)) return
        const results = content.flatMap((block) =>
          Option.toArray(decodeToolResultBlock(block)),
        )
        for (const result of results)
          if (toolStillRunning(message.tool_use_result))
            stillRunningToolCalls.add(result.tool_use_id)
          else {
            stillRunningToolCalls.delete(result.tool_use_id)
            input.onToolCallEnded(result.tool_use_id)
          }
        if (message.parent_tool_use_id !== null || results.length === 0) return
        closeAssistantMessage()
        for (const result of results) completeToolCall(result)
        return
      }
      sessionId = message.session_id ?? sessionId
      if (typeof message.api_error_status === "number")
        apiErrorStatus = message.api_error_status
      if (
        typeof message.api_error_status === "number" &&
        CREDENTIAL_REJECTION_STATUSES.has(message.api_error_status)
      )
        credentialFailure ??= claudeCredentialRejected()
      closeAssistantMessage()
      const text = message.result ?? ""
      if (
        (message.is_error === true ||
          message.subtype !== "success" ||
          typeof message.api_error_status === "number") &&
        claudeReportsLoginRevoked(text)
      )
        credentialFailure = claudeLoginRevoked()
      outcome =
        message.subtype === "success" && message.is_error !== true
          ? { kind: "succeeded", text }
          : {
              kind: "failed",
              message:
                (message.subtype === "success"
                  ? text.trim()
                  : failureText(message.errors)) ||
                `Claude reported ${message.subtype}.`,
            }
    },
    finish() {
      closeAssistantMessage()
      for (const toolCallId of Array.from(stillRunningToolCalls)) {
        stillRunningToolCalls.delete(toolCallId)
        input.onToolCallEnded(toolCallId)
      }
      for (const [toolCallID, pending] of Array.from(pendingTools)) {
        pendingTools.delete(toolCallID)
        input.emitter.completeToolCall({
          toolCallID,
          toolName: pending.toolName,
          args: pending.args,
          contentIndex: pending.contentIndex,
          result: {
            content: [{ type: "input_text", text: INTERRUPTED_TOOL_RESULT }],
            details: { interrupted: true },
          },
          isError: true,
        })
      }
    },
    sessionId: () => sessionId,
    consumedUserMessages: () => consumed,
    helpersRunning: () => helpersRunning,
    helperRan: () => helperRan,
    outcome: () => outcome,
    credentialFailure: () => credentialFailure,
    apiErrorStatus: () => apiErrorStatus,
    failedTransiently: () =>
      outcome?.kind === "failed" &&
      lastApiError !== undefined &&
      TRANSIENT_API_ERRORS.has(lastApiError),
  }
}

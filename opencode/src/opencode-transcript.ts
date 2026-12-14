import type { OpenCodeEvent } from "#opencode/opencode-server"
import type { ProcessorModelTransportUsage } from "@outer/processor"
import type { Executor } from "@outer/processor/executor"
import { Option, Schema } from "effect"

type OpenCodeTurnEmitter = ReturnType<
  typeof Executor.turn.programmaticEmitter.create
>

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>

const ErrorSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})

const ContentSchema = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    text: Schema.optional(Schema.String),
    uri: Schema.optional(Schema.String),
    mime: Schema.optional(Schema.String),
  }),
)

const SessionScopedSchema = Schema.Struct({ sessionID: Schema.String })
const PartSchema = Schema.Struct({
  assistantMessageID: Schema.String,
  ordinal: Schema.Number,
  delta: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
})
const ToolStartedSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
})
const ToolCalledSchema = Schema.Struct({
  id: Schema.String,
  input: JsonRecordSchema,
})
const ToolEndedSchema = Schema.Struct({
  id: Schema.String,
  content: Schema.optional(ContentSchema),
  error: Schema.optional(ErrorSchema),
})
const TokensSchema = Schema.Struct({
  tokens: Schema.Struct({
    input: Schema.Number,
    output: Schema.Number,
    reasoning: Schema.optional(Schema.Number),
    cache: Schema.optional(
      Schema.Struct({
        read: Schema.optional(Schema.Number),
        write: Schema.optional(Schema.Number),
      }),
    ),
  }),
})
const FailedSchema = Schema.Struct({ error: ErrorSchema })
const InterruptedSchema = Schema.Struct({ reason: Schema.String })
const InboxSchema = Schema.Struct({ inboxID: Schema.String })

const decode =
  <A>(schema: Schema.Codec<A, A>) =>
  (data: OpenCodeEvent["data"]) =>
    Option.getOrUndefined(Schema.decodeUnknownOption(schema)(data))

const decodeScoped = decode(SessionScopedSchema)
const decodePart = decode(PartSchema)
const decodeToolStarted = decode(ToolStartedSchema)
const decodeToolCalled = decode(ToolCalledSchema)
const decodeToolEnded = decode(ToolEndedSchema)
const decodeTokens = decode(TokensSchema)
const decodeFailed = decode(FailedSchema)
const decodeInterrupted = decode(InterruptedSchema)
const decodeInbox = decode(InboxSchema)

const INTERRUPTED_TOOL_RESULT =
  "OpenCode stopped before this tool call returned a result."

export type OpenCodeExecutionEnd =
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "failed"
      readonly message: string
      readonly providerTransient?: boolean
    }
  | { readonly kind: "interrupted"; readonly reason: string }

type PendingTool = {
  readonly toolName: string
  readonly args: JsonRecord
  readonly contentIndex: number
}

function tokenCount(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

function stepUsage(
  data: OpenCodeEvent["data"],
): ProcessorModelTransportUsage | undefined {
  const tokens = decodeTokens(data)?.tokens
  if (!tokens) return undefined
  const usage = {
    input: tokenCount(tokens.input),
    output: tokenCount(tokens.output),
    cacheRead: tokenCount(tokens.cache?.read),
    cacheWrite: tokenCount(tokens.cache?.write),
  }
  return {
    ...usage,
    reasoningTokens: tokenCount(tokens.reasoning),
    totalTokens:
      usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
  }
}

const OPENCODE_TRANSIENT_ERRORS: ReadonlySet<string> = new Set([
  "provider.rate-limit",
  "provider.internal",
  "provider.transport",
  "provider.timeout",
])

function transientError(
  error: Schema.Schema.Type<typeof ErrorSchema> | undefined,
) {
  return error?.type !== undefined && OPENCODE_TRANSIENT_ERRORS.has(error.type)
}

function errorText(error: Schema.Schema.Type<typeof ErrorSchema> | undefined) {
  return (
    error?.message?.trim() ||
    (error?.type ? `OpenCode reported ${error.type}.` : "OpenCode failed.")
  )
}

type ToolResultPart =
  | { readonly type: "input_text"; readonly text: string }
  | {
      readonly type: "input_image"
      readonly imageUrl: string
      readonly mime: string
    }

function toolResultContent(
  content: Schema.Schema.Type<typeof ContentSchema> | undefined,
): ReadonlyArray<ToolResultPart> {
  return (content ?? []).flatMap(
    (part): ReadonlyArray<ToolResultPart> =>
      part.type === "text" && part.text !== undefined
        ? [{ type: "input_text" as const, text: part.text }]
        : part.type === "file" &&
            part.uri !== undefined &&
            part.mime?.startsWith("image/") === true
          ? [
              {
                type: "input_image" as const,
                imageUrl: part.uri,
                mime: part.mime,
              },
            ]
          : [],
  )
}

const workspaceAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.optional(Schema.Union([Schema.String, ContentSchema])),
    metadata: Schema.optional(Schema.Json),
    output: Schema.optional(Schema.Json),
  }),
)

export function openCodeWorkspaceResult(name: string, value: Schema.Json) {
  const result = workspaceAnswer(value)
  if (Option.isNone(result)) return undefined
  const { content, output, metadata } = result.value
  const parts =
    typeof content === "string"
      ? [{ type: "input_text", text: content }]
      : toolResultContent(content)
  if (parts.length === 0 && output === undefined) return undefined
  const details: Record<string, Schema.Json> = {}
  if (name !== "read" && output !== undefined) details.output = output
  if (metadata !== undefined) details.metadata = metadata
  return Schema.decodeUnknownSync(Schema.Json)({
    content:
      parts.length > 0
        ? parts
        : [{ type: "input_text", text: JSON.stringify(output) }],
    details,
    isError: false,
  })
}

export type OpenCodeTranscriptProjector = ReturnType<
  typeof makeOpenCodeTranscriptProjector
>

export function makeOpenCodeTranscriptProjector(input: {
  readonly sessionId: string
  readonly emitter: OpenCodeTurnEmitter
  readonly onModelTurn: () => void
  readonly onUsage: (usage: ProcessorModelTransportUsage) => void
  readonly onDelivered: (inboxId: string) => void
  readonly onEnded: (end: OpenCodeExecutionEnd) => void
  readonly toolName: (name: string) => string
}) {
  let openMessage: string | undefined
  let nextContentIndex = 0
  const parts = new Map<string, number>()
  const texts = new Map<number, string>()
  let reply = ""
  let stepError: string | undefined
  let stepFailedTransiently = false
  const toolNames = new Map<string, string>()
  const pendingTools = new Map<string, PendingTool>()

  const closeMessage = () => {
    if (openMessage === undefined) return
    input.emitter.completeAssistantMessage()
    openMessage = undefined
  }
  const openStep = (messageId: string) => {
    if (openMessage === messageId) return
    closeMessage()
    input.onModelTurn()
    openMessage = messageId
    nextContentIndex = 0
    parts.clear()
    texts.clear()
  }
  const indexFor = (key: string) => {
    const existing = parts.get(key)
    if (existing !== undefined) return existing
    const index = nextContentIndex
    nextContentIndex += 1
    parts.set(key, index)
    return index
  }
  const completeTool = (
    toolCallId: string,
    result: {
      readonly content: ReadonlyArray<ToolResultPart>
      readonly error?: string
    },
  ) => {
    const pending = pendingTools.get(toolCallId)
    if (pending === undefined) return
    pendingTools.delete(toolCallId)
    input.emitter.completeToolCall({
      toolCallID: toolCallId,
      toolName: pending.toolName,
      args: pending.args,
      contentIndex: pending.contentIndex,
      result: {
        content:
          result.content.length > 0 || result.error === undefined
            ? [...result.content]
            : [{ type: "input_text", text: result.error }],
        details: {},
      },
      isError: result.error !== undefined,
    })
  }

  return {
    handle(event: OpenCodeEvent) {
      if (decodeScoped(event.data)?.sessionID !== input.sessionId) return
      switch (event.type) {
        case "session.step.started": {
          const step = decode(
            Schema.Struct({ assistantMessageID: Schema.String }),
          )(event.data)
          if (step) openStep(step.assistantMessageID)
          return
        }
        case "session.text.started":
        case "session.text.delta":
        case "session.text.ended":
        case "session.reasoning.started":
        case "session.reasoning.delta":
        case "session.reasoning.ended": {
          const part = decodePart(event.data)
          if (!part) return
          openStep(part.assistantMessageID)
          const reasoning = event.type.startsWith("session.reasoning")
          const contentIndex = indexFor(
            `${reasoning ? "reasoning" : "text"}:${part.ordinal}`,
          )
          const phase = event.type.slice(event.type.lastIndexOf(".") + 1)
          if (phase === "started") {
            if (reasoning) input.emitter.beginReasoningPart({ contentIndex })
            else input.emitter.beginTextPart({ contentIndex })
            return
          }
          if (phase === "delta") {
            if (part.delta === undefined) return
            if (reasoning)
              input.emitter.appendReasoningDelta({
                contentIndex,
                delta: part.delta,
              })
            else
              input.emitter.appendTextDelta({ contentIndex, delta: part.delta })
            return
          }
          const content = part.text ?? ""
          if (reasoning)
            input.emitter.completeReasoningPart({ contentIndex, content })
          else {
            input.emitter.completeTextPart({ contentIndex, content })
            texts.set(part.ordinal, content)
          }
          return
        }
        case "session.tool.input.started": {
          const started = decodeToolStarted(event.data)
          if (!started || pendingTools.has(started.id)) return
          const toolName = input.toolName(started.name)
          toolNames.set(started.id, toolName)
          const pending = {
            toolName,
            args: {},
            contentIndex: indexFor(`tool:${started.id}`),
          }
          pendingTools.set(started.id, pending)
          input.emitter.beginToolCall({ toolCallID: started.id, ...pending })
          return
        }
        case "session.tool.called": {
          const called = decodeToolCalled(event.data)
          if (!called) return
          const contentIndex =
            pendingTools.get(called.id)?.contentIndex ??
            indexFor(`tool:${called.id}`)
          const pending = {
            toolName: toolNames.get(called.id) ?? "tool",
            args: called.input,
            contentIndex,
          }
          pendingTools.set(called.id, pending)
          input.emitter.beginToolCall({
            toolCallID: called.id,
            toolName: pending.toolName,
            args: pending.args,
            contentIndex,
          })
          return
        }
        case "session.step.streamed":
          closeMessage()
          return
        case "session.tool.success":
        case "session.tool.failed": {
          const ended = decodeToolEnded(event.data)
          if (!ended) return
          completeTool(ended.id, {
            content: toolResultContent(ended.content),
            ...(event.type === "session.tool.failed"
              ? { error: errorText(ended.error) }
              : {}),
          })
          return
        }
        case "session.step.ended": {
          closeMessage()
          const usage = stepUsage(event.data)
          if (usage) input.onUsage(usage)
          const stepText = [...texts.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, text]) => text)
            .join("\n")
            .trim()
          if (stepText) reply = stepText
          return
        }
        case "session.step.failed": {
          closeMessage()
          const failed = decodeFailed(event.data)?.error
          stepError = errorText(failed)
          stepFailedTransiently = transientError(failed)
          return
        }
        case "session.inbox.delivered": {
          const delivered = decodeInbox(event.data)
          if (delivered) input.onDelivered(delivered.inboxID)
          return
        }
        case "session.execution.succeeded":
          input.onEnded({ kind: "succeeded" })
          return
        case "session.execution.failed": {
          const failed = decodeFailed(event.data)?.error
          input.onEnded({
            kind: "failed",
            message: errorText(failed),
            providerTransient: transientError(failed),
          })
          return
        }
        case "session.execution.interrupted":
          input.onEnded({
            kind: "interrupted",
            reason: decodeInterrupted(event.data)?.reason ?? "user",
          })
          return
        default:
          return
      }
    },
    finish() {
      closeMessage()
      for (const toolCallId of Array.from(pendingTools.keys()))
        completeTool(toolCallId, {
          content: [],
          error: INTERRUPTED_TOOL_RESULT,
        })
    },
    reply: () => reply,
    stepError: () => stepError,
    stepFailedTransiently: () => stepFailedTransiently,
  }
}

export type OpenCodeLlmTurnEnd =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "interrupted" }

export function makeOpenCodeLlmTurn(input: {
  readonly sessionId: string
  readonly onModelTurn: () => void
  readonly onUsage: (usage: ProcessorModelTransportUsage) => void
  readonly onEnded: (end: OpenCodeLlmTurnEnd) => void
}) {
  const texts = new Map<number, string>()
  let reply = ""
  let stepError: string | undefined
  let unmetered = false
  return {
    handle(event: OpenCodeEvent) {
      if (decodeScoped(event.data)?.sessionID !== input.sessionId) return
      switch (event.type) {
        case "session.step.started":
          texts.clear()
          input.onModelTurn()
          return
        case "session.text.ended": {
          const part = decodePart(event.data)
          if (part) texts.set(part.ordinal, part.text ?? "")
          return
        }
        case "session.step.ended": {
          const usage = stepUsage(event.data)
          if (usage) input.onUsage(usage)
          else unmetered = true
          const stepText = [...texts.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, text]) => text)
            .join("\n")
            .trim()
          if (stepText) reply = stepText
          return
        }
        case "session.step.failed":
          stepError = errorText(decodeFailed(event.data)?.error)
          return
        case "session.execution.succeeded":
          input.onEnded(
            unmetered
              ? {
                  kind: "failed",
                  message:
                    "OpenCode reported no token usage for a model turn, so the llm() call cannot be charged.",
                }
              : reply
                ? { kind: "answered", text: reply }
                : {
                    kind: "failed",
                    message: stepError ?? "OpenCode completed without a reply.",
                  },
          )
          return
        case "session.execution.failed":
          input.onEnded({
            kind: "failed",
            message: errorText(decodeFailed(event.data)?.error),
          })
          return
        case "session.execution.interrupted":
          input.onEnded({ kind: "interrupted" })
          return
        default:
          return
      }
    },
  }
}

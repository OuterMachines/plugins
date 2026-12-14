import { isProgramTool } from "@outer/processor/program-settle-rule"
import type { ProcessorModelTransportUsage } from "@outer/processor"
import type { Executor } from "@outer/processor/executor"
import { Option, Schema } from "effect"

type CursorTurnEmitter = ReturnType<
  typeof Executor.turn.programmaticEmitter.create
>

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)

const ToolCallSchema = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    args: Schema.optional(Schema.Json),
    result: Schema.optional(Schema.Json),
  }),
  [JsonRecordSchema],
)

const CursorUpdateSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text-delta"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("thinking-delta"),
    text: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("thinking-completed") }),
  Schema.Struct({ type: Schema.Literal("step-started") }),
  Schema.Struct({ type: Schema.Literal("summary-started") }),
  Schema.Struct({
    type: Schema.Literals(["tool-call-started", "partial-tool-call"]),
    callId: Schema.String,
    toolCall: ToolCallSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("tool-call-completed"),
    callId: Schema.String,
    toolCall: ToolCallSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("turn-ended"),
    usage: Schema.optional(
      Schema.Struct({
        inputTokens: Schema.Number,
        outputTokens: Schema.Number,
        cacheReadTokens: Schema.Number,
        cacheWriteTokens: Schema.Number,
        reasoningTokens: Schema.optional(Schema.Number),
      }),
    ),
  }),
])
const decodeCursorUpdate = Schema.decodeUnknownOption(CursorUpdateSchema)

const McpArgsSchema = Schema.Struct({
  toolName: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  args: Schema.optional(JsonRecordSchema),
})

const ResultStatusSchema = Schema.Struct({ status: Schema.String })

const decodeProgramResult = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literal("success"),
    value: Schema.Struct({
      content: Schema.Tuple([
        Schema.Struct({ text: Schema.Struct({ text: Schema.String }) }),
      ]),
    }),
  }),
)

function resultText(name: string, value: Schema.Json | undefined) {
  if (isProgramTool(name)) {
    const decoded = decodeProgramResult(value)
    if (Option.isSome(decoded)) return decoded.value.value.content[0].text.text
  }
  return JSON.stringify(value ?? null)
}

type PendingToolCall = {
  readonly toolName: string
  readonly args: Readonly<Record<string, Schema.Json>>
  readonly contentIndex: number
}

const INTERRUPTED_TOOL_RESULT =
  "Cursor stopped before this tool call returned a result."

function toolIdentity(toolCall: Schema.Schema.Type<typeof ToolCallSchema>) {
  if (toolCall.type === "mcp") {
    const mcp = Option.getOrUndefined(
      Schema.decodeUnknownOption(McpArgsSchema)(toolCall.args),
    )
    return {
      toolName: mcp?.toolName ?? mcp?.name ?? "mcp",
      args: mcp?.args ?? {},
    }
  }
  return {
    toolName: toolCall.type,
    args: Option.getOrElse(
      Schema.decodeUnknownOption(JsonRecordSchema)(toolCall.args),
      () => ({}),
    ),
  }
}

function toolFailed(result: Schema.Json | undefined) {
  return Option.exists(
    Schema.decodeUnknownOption(ResultStatusSchema)(result),
    (decoded) => decoded.status !== "success",
  )
}

export type CursorTranscriptProjector = {
  readonly handle: (update: Schema.Json) => void
  readonly finish: () => void
  readonly text: () => string
}

export function makeCursorTranscriptProjector(input: {
  readonly emitter: CursorTurnEmitter
  readonly onModelTurn: () => void
  readonly onUsage: (usage: ProcessorModelTransportUsage) => void
}): CursorTranscriptProjector {
  let nextContentIndex = 0
  let openText: { readonly index: number; content: string } | undefined
  let openReasoning: { readonly index: number; content: string } | undefined
  let modelTurnOpen = false
  let lastText = ""
  const pendingTools = new Map<string, PendingToolCall>()

  const ensureModelTurn = () => {
    if (modelTurnOpen) return
    modelTurnOpen = true
    input.onModelTurn()
  }
  const closeText = () => {
    if (!openText) return
    input.emitter.completeTextPart({
      contentIndex: openText.index,
      content: openText.content,
    })
    lastText = openText.content
    openText = undefined
  }
  const closeReasoning = () => {
    if (!openReasoning) return
    input.emitter.completeReasoningPart({
      contentIndex: openReasoning.index,
      content: openReasoning.content,
    })
    openReasoning = undefined
  }
  const nextIndex = () => {
    const index = nextContentIndex
    nextContentIndex += 1
    return index
  }

  return {
    handle(raw) {
      const decoded = decodeCursorUpdate(raw)
      if (Option.isNone(decoded)) return
      const update = decoded.value
      switch (update.type) {
        case "summary-started":
        case "step-started":
          modelTurnOpen = false
          ensureModelTurn()
          return
        case "text-delta": {
          ensureModelTurn()
          closeReasoning()
          if (!openText) {
            openText = { index: nextIndex(), content: "" }
            input.emitter.beginTextPart({ contentIndex: openText.index })
          }
          openText.content += update.text
          input.emitter.appendTextDelta({
            contentIndex: openText.index,
            delta: update.text,
          })
          return
        }
        case "thinking-delta": {
          ensureModelTurn()
          if (!openReasoning) {
            openReasoning = { index: nextIndex(), content: "" }
            input.emitter.beginReasoningPart({
              contentIndex: openReasoning.index,
            })
          }
          openReasoning.content += update.text
          input.emitter.appendReasoningDelta({
            contentIndex: openReasoning.index,
            delta: update.text,
          })
          return
        }
        case "thinking-completed":
          closeReasoning()
          return
        case "partial-tool-call":
        case "tool-call-started": {
          ensureModelTurn()
          closeText()
          closeReasoning()
          const identity = toolIdentity(update.toolCall)
          if (identity.toolName === "mcp") return
          const pending = {
            ...identity,
            contentIndex:
              pendingTools.get(update.callId)?.contentIndex ?? nextIndex(),
          }
          pendingTools.set(update.callId, pending)
          input.emitter.beginToolCall({
            toolCallID: update.callId,
            toolName: pending.toolName,
            args: pending.args,
            contentIndex: pending.contentIndex,
          })
          return
        }
        case "tool-call-completed": {
          const pending = pendingTools.get(update.callId)
          if (!pending) return
          pendingTools.delete(update.callId)
          input.emitter.completeToolCall({
            toolCallID: update.callId,
            toolName: pending.toolName,
            args: pending.args,
            contentIndex: pending.contentIndex,
            result: {
              content: [
                {
                  type: "input_text",
                  text: resultText(pending.toolName, update.toolCall.result),
                },
              ],
              details: {},
            },
            isError: toolFailed(update.toolCall.result),
          })
          return
        }
        case "turn-ended": {
          closeText()
          closeReasoning()
          if (update.usage) {
            const usage = update.usage
            input.onUsage({
              inputTokens: Math.max(0, Math.trunc(usage.inputTokens)),
              outputTokens: Math.max(0, Math.trunc(usage.outputTokens)),
              cacheRead: Math.max(0, Math.trunc(usage.cacheReadTokens)),
              cacheWrite: Math.max(0, Math.trunc(usage.cacheWriteTokens)),
              totalTokens: Math.max(
                0,
                Math.trunc(usage.inputTokens + usage.outputTokens),
              ),
            })
          }
          input.emitter.completeAssistantMessage()
          modelTurnOpen = false
          nextContentIndex = 0
          return
        }
      }
    },
    finish() {
      closeText()
      closeReasoning()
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
      input.emitter.completeAssistantMessage()
    },
    text: () => (openText ? openText.content : lastText),
  }
}

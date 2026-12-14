import {
  CompletedBlockBuffer,
  makeIsoTimestamp,
  makeItemID,
  makePartID,
  makeTranscriptEventID,
  makeTurnID,
  type PartType,
  type TranscriptEventDraft,
  type TranscriptPartFieldName,
} from "@outer/transcript"
import {
  OUTER_DEFERRED_MCP_SERVER_NAME,
  OUTER_MCP_SERVER_NAME,
} from "@outer/processor/executor"
import { Effect, Option, Schema } from "effect"
import { CODEX_PLUGIN_ID } from "#codex/config"

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonValue = Schema.Schema.Type<typeof Schema.Json>
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>
type MutableJsonRecord = { [key: string]: JsonValue }
const decodeJson = Schema.decodeUnknownSync(Schema.Json)

type ActiveToolPart = {
  partId: string
  contentIndex: number
  startTime: number
  tool: string
  rawInput: string
  input: JsonRecord
  outputText: string
}

type DecodedCodexTurnError = {
  message?: string
  additionalDetails?: string
  codexErrorInfo?: JsonValue
}

type ToolDescriptor = {
  tool: string
  rawInput: string
  input: JsonRecord
}

type AgentMessagePhase = "commentary" | "final_answer" | "unknown"

type CodexTurnIdentity = {
  readonly runId: string
  readonly cwd: string
}

export type CodexTurnOutcome =
  | { readonly status: "succeeded"; readonly text: string }
  | {
      readonly status: "failed"
      readonly error: string
      readonly interrupted: boolean
      readonly contextLengthExceeded: boolean
      readonly providerTransient: boolean
    }

type ActiveTurn = {
  identity: CodexTurnIdentity
  threadId: string
  turnId?: string
  startedAt: number
  nextTranscriptContentIndex: number
  assistantItemCreated: boolean
  transcriptItemStarted: boolean
  transcriptCompleted: boolean
  transcriptStartedParts: Set<string>
  transcriptCompletedParts: Set<string>
  transcriptPartContentIndexes: Map<string, number>
  transcriptPartBlocks: Map<
    string,
    { readonly buffer: CompletedBlockBuffer; count: number }
  >
  transcriptPartFields: Map<string, Map<TranscriptPartFieldName, string>>
  assistantText: string
  answerItemId?: string
  answerPartId: string
  commentaryText: Map<string, string>
  agentMessagePhases: Map<string, AgentMessagePhase>
  planText: Map<string, string>
  reasoningText: Map<string, string>
  toolParts: Map<string, ActiveToolPart>
  turnError?: DecodedCodexTurnError
  retriedByCodex: boolean
  settle: (outcome: CodexTurnOutcome) => void
}

export function asRecord(value: JsonValue | undefined): JsonRecord {
  return Option.getOrElse(
    Schema.decodeUnknownOption(JsonRecordSchema)(value),
    () => ({}),
  )
}

function stringifyJson(value: JsonValue) {
  return JSON.stringify(value, null, 2)
}

const McpResultContentSchema = Schema.StructWithRest(
  Schema.Struct({ content: Schema.Array(Schema.Json) }),
  [JsonRecordSchema],
)
const McpInlineMediaSchema = Schema.Struct({
  type: Schema.Literals(["image", "audio"]),
  data: Schema.String,
  mimeType: Schema.String,
})
const decodeMcpResultContent = Schema.decodeUnknownOption(
  McpResultContentSchema,
)
const decodeMcpInlineMedia = Schema.decodeUnknownOption(McpInlineMediaSchema)

function withoutInlineMedia(result: JsonValue): JsonValue {
  return Option.match(decodeMcpResultContent(result), {
    onNone: () => result,
    onSome: (record) => ({
      ...record,
      content: record.content.map((item) =>
        Option.match(decodeMcpInlineMedia(item), {
          onNone: () => item,
          onSome: (media) => ({
            type: media.type,
            mimeType: media.mimeType,
            bytes: Math.floor((media.data.replace(/=+$/u, "").length * 3) / 4),
          }),
        }),
      ),
    }),
  })
}

const CODEX_FINAL_TEXT_PART_ID = "codex-text"
const CODEX_TERMINAL_INPUT_TOOL = "write_stdin"
const CODEX_TERMINAL_INTERACTION = "item/commandExecution/terminalInteraction"

function commentaryPartId(itemId: string): string {
  return `commentary-${itemId}`
}

function buildCommentaryTextMetadata(itemId: string) {
  return {
    phase: "commentary",
    codexItemId: itemId,
  }
}

export function trimmedString(
  value: JsonValue | undefined,
): string | undefined {
  const decoded = Schema.decodeUnknownOption(Schema.String)(value)
  if (Option.isNone(decoded)) return undefined
  const trimmed = decoded.value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function rawString(value: JsonValue | undefined): string | undefined {
  return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(value))
}

export function buildMcpElicitationResponse(input: {
  decision: "submit" | "decline" | "cancel"
  content?: JsonRecord
  meta?: JsonValue
}) {
  return {
    action:
      input.decision === "submit"
        ? "accept"
        : input.decision === "decline"
          ? "decline"
          : "cancel",
    content: input.decision === "submit" ? input.content || null : null,
    _meta: input.meta ?? null,
  }
}

function transcriptContentIndexForPart(
  state: Pick<
    ActiveTurn,
    "nextTranscriptContentIndex" | "transcriptPartContentIndexes"
  >,
  partID: string,
): number {
  const existing = state.transcriptPartContentIndexes.get(partID)
  if (existing !== undefined) {
    return existing
  }
  const next = state.nextTranscriptContentIndex
  state.nextTranscriptContentIndex += 1
  state.transcriptPartContentIndexes.set(partID, next)
  return next
}

function codexErrorInfoTag(value: JsonValue | undefined): string | null {
  const stringValue = rawString(value)
  if (stringValue !== undefined) return stringValue.trim() || null
  const record = asRecord(value)
  const entry = Object.keys(record)[0]
  return entry?.trim() || null
}

function exactCodexErrorCode(
  value: JsonValue | undefined,
  depth = 0,
): string | null {
  if (depth > 4) return null
  const record = asRecord(value)
  if (!Object.keys(record).length) return null

  const codexErrorInfo =
    record.codexErrorInfo ?? record.codex_error_info ?? undefined
  const codexInfoTag = codexErrorInfoTag(codexErrorInfo)
  if (codexInfoTag) return codexInfoTag

  const code = trimmedString(record.code)
  if (code) return code

  return (
    exactCodexErrorCode(record.error, depth + 1) ||
    exactCodexErrorCode(record.details, depth + 1) ||
    exactCodexErrorCode(record.data, depth + 1)
  )
}

const CODEX_TRANSIENT_ERRORS: ReadonlySet<string> = new Set([
  "serverOverloaded",
  "rateLimitExceeded",
  "internalServerError",
])

const CODEX_TRANSIENT_WHEN_STATUS_IS_TRANSIENT: ReadonlySet<string> = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
])

const CODEX_UNCLASSED_ERRORS: ReadonlySet<string> = new Set(["other"])

function transientHttpStatus(status: JsonValue | undefined) {
  return (
    status === undefined ||
    status === null ||
    status === 408 ||
    status === 429 ||
    (typeof status === "number" && status >= 500)
  )
}

function failedTransientlyByCodex(input: {
  readonly codexErrorInfo: JsonValue | undefined
  readonly retriedByCodex: boolean
}) {
  const tag = codexErrorInfoTag(input.codexErrorInfo)
  if (tag === null || CODEX_UNCLASSED_ERRORS.has(tag))
    return input.retriedByCodex
  if (CODEX_TRANSIENT_ERRORS.has(tag)) return true
  return (
    CODEX_TRANSIENT_WHEN_STATUS_IS_TRANSIENT.has(tag) &&
    transientHttpStatus(
      asRecord(asRecord(input.codexErrorInfo)[tag]).httpStatusCode,
    )
  )
}

function isContextLengthExceededError(input: {
  error?: JsonValue
  codexErrorInfo?: JsonValue
}): boolean {
  const code =
    codexErrorInfoTag(input.codexErrorInfo) ?? exactCodexErrorCode(input.error)
  return code === "contextWindowExceeded" || code === "context_length_exceeded"
}

function decodeTurnError(
  value: JsonValue | undefined,
): DecodedCodexTurnError | null {
  const record = asRecord(value)
  if (!Object.keys(record).length) return null
  const message = trimmedString(record.message)
  const additionalDetails =
    trimmedString(record.additionalDetails) ||
    trimmedString(asRecord(record.details).message)
  const codexErrorInfo =
    record.codexErrorInfo ?? record.codex_error_info ?? undefined
  const decoded: DecodedCodexTurnError = {}
  if (message) decoded.message = message
  if (additionalDetails) decoded.additionalDetails = additionalDetails
  if (codexErrorInfo !== undefined) decoded.codexErrorInfo = codexErrorInfo
  return decoded
}

function buildAssistantItemMetadata(input: {
  createdAt: number
  cwd: string
  completedAt?: number
  error?: string
}) {
  const time: MutableJsonRecord = {}
  time.created = input.createdAt
  if (input.completedAt !== undefined) time.completed = input.completedAt

  const metadata: MutableJsonRecord = {}
  metadata.id = "codex-assistant"
  metadata.role = "assistant"
  metadata.time = time
  metadata.parentID = "root"
  metadata.modelID = "codex"
  metadata.providerID = CODEX_PLUGIN_ID
  metadata.path = {
    cwd: input.cwd,
    root: "",
  }
  metadata.cost = 0
  metadata.tokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  }
  if (input.completedAt) metadata.finish = input.error ? "error" : "stop"
  if (input.error) {
    metadata.error = {
      name: "CodexError",
      data: { message: input.error },
    }
  }
  return metadata
}

const CODEX_MODEL_TOOL_OUTPUT_TOKENS = 10_000
const CODEX_CHARACTERS_PER_TOKEN = 4

const isHighSurrogate = (text: string, index: number) => {
  const code = text.charCodeAt(index)
  return code >= 0xd800 && code <= 0xdbff
}

function codexModelToolOutput(text: string): string {
  const kept = CODEX_MODEL_TOOL_OUTPUT_TOKENS * CODEX_CHARACTERS_PER_TOKEN
  if (text.length <= kept) return text
  const half = kept / 2
  const headEnd = isHighSurrogate(text, half - 1) ? half - 1 : half
  const tailStart = isHighSurrogate(text, text.length - half - 1)
    ? text.length - half + 1
    : text.length - half
  const truncated = Math.ceil(
    (tailStart - headEnd) / CODEX_CHARACTERS_PER_TOKEN,
  )
  return `${text.slice(0, headEnd)}…${truncated} tokens truncated…${text.slice(tailStart)}`
}

function buildToolSummary(input: {
  item: JsonRecord
  activeTool?: ActiveToolPart
}): string {
  const summary = toolSummaryText(input)
  return input.item.type === "commandExecution"
    ? codexModelToolOutput(summary)
    : summary
}

function toolSummaryText(input: {
  item: JsonRecord
  activeTool?: ActiveToolPart
}): string {
  if (input.item.type === "fileChange" && Array.isArray(input.item.changes)) {
    return input.item.changes
      .map((change) => {
        const record = asRecord(change)
        const pathValue =
          trimmedString(record.filePath) || trimmedString(record.path) || "file"
        return `Updated ${pathValue}`
      })
      .join("\n")
  }

  const aggregatedOutput = rawString(input.item.aggregatedOutput)
  if (aggregatedOutput) {
    return aggregatedOutput
  }

  const errorMessage =
    trimmedString(asRecord(input.item.error).message) ||
    trimmedString(asRecord(asRecord(input.item.error).details).message)
  if (errorMessage) {
    return errorMessage
  }

  const stderr = rawString(input.item.stderr)
  if (stderr) {
    return stderr
  }

  const output = rawString(input.item.output)
  if (output) {
    return output
  }

  if (input.item.type === "dynamicToolCall") {
    const content = input.item.contentItems
    if (!Array.isArray(content)) return ""
    return content
      .flatMap((part) => {
        const item = asRecord(part)
        return item.type === "inputText" && typeof item.text === "string"
          ? [item.text]
          : []
      })
      .join("\n")
  }

  if (input.item.type === "mcpToolCall") {
    const result = input.item.result
    const resultText = rawString(result)
    if (resultText !== undefined) return resultText
    if (result !== undefined) {
      return stringifyJson(withoutInlineMedia(result))
    }
  }

  if (input.item.type === "webSearch") {
    const query = trimmedString(input.item.query)
    if (query) {
      return `Searched for ${query}`
    }
  }

  if (input.item.type === "imageView") {
    const pathValue = trimmedString(input.item.path)
    if (pathValue) {
      return `Viewed ${pathValue}`
    }
  }

  if (input.item.type === "imageGeneration") {
    const pathValue = trimmedString(input.item.savedPath)
    if (pathValue) {
      return `Generated ${pathValue}`
    }
  }

  return input.activeTool?.outputText || ""
}

type TurnLocator = {
  turnId?: string
  threadId?: string
}

function resolveTurnLocator(params: JsonRecord): TurnLocator {
  const turnRecord = asRecord(params.turn)
  return {
    turnId:
      trimmedString(params.turnId) ||
      trimmedString(turnRecord.turnId) ||
      trimmedString(turnRecord.id) ||
      trimmedString(params.id),
    threadId:
      trimmedString(params.threadId) || trimmedString(turnRecord.threadId),
  }
}

function buildToolDescriptor(item: JsonRecord): ToolDescriptor | undefined {
  const itemType = trimmedString(item.type)
  if (!itemType) {
    return undefined
  }

  if (itemType === "commandExecution") {
    const command = trimmedString(item.command) || "command"
    const commandInput: MutableJsonRecord = {}
    commandInput.command = command
    const cwd = trimmedString(item.cwd)
    if (cwd) commandInput.cwd = cwd
    return {
      tool: "bash",
      rawInput: command,
      input: commandInput,
    }
  }

  if (itemType === "fileChange") {
    return {
      tool: "file_change",
      rawInput: "file change",
      input: {},
    }
  }

  if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
    const server = trimmedString(item.server)
    const tool = trimmedString(item.tool) || "mcp_tool"
    const argumentsValue = item.arguments
    const argumentsRecord =
      Schema.decodeUnknownOption(JsonRecordSchema)(argumentsValue)
    return {
      tool:
        server &&
        server !== OUTER_MCP_SERVER_NAME &&
        server !== OUTER_DEFERRED_MCP_SERVER_NAME
          ? `${server}/${tool}`
          : tool,
      rawInput:
        argumentsValue === undefined ? tool : stringifyJson(argumentsValue),
      input: Option.isSome(argumentsRecord)
        ? argumentsRecord.value
        : argumentsValue === undefined
          ? {}
          : { arguments: argumentsValue },
    }
  }

  if (itemType === "webSearch") {
    const query = trimmedString(item.query) || "web search"
    const searchInput: MutableJsonRecord = {}
    searchInput.query = query
    if (item.action !== undefined) searchInput.action = item.action
    return {
      tool: "web_search",
      rawInput: query,
      input: searchInput,
    }
  }

  if (itemType === "imageView") {
    const pathValue = trimmedString(item.path) || "image"
    return {
      tool: "image_view",
      rawInput: pathValue,
      input: {
        path: pathValue,
      },
    }
  }

  if (itemType === "imageGeneration") {
    const prompt = trimmedString(item.revisedPrompt)
    return {
      tool: "image_generation",
      rawInput: prompt || "image",
      input: prompt ? { prompt } : {},
    }
  }

  if (itemType === "collabToolCall") {
    const tool = trimmedString(item.tool) || "delegate"
    const collabInput: MutableJsonRecord = {}
    const senderThreadId = trimmedString(item.senderThreadId)
    const receiverThreadId = trimmedString(item.receiverThreadId)
    const newThreadId = trimmedString(item.newThreadId)
    if (senderThreadId) collabInput.senderThreadId = senderThreadId
    if (receiverThreadId) collabInput.receiverThreadId = receiverThreadId
    if (newThreadId) collabInput.newThreadId = newThreadId
    return {
      tool,
      rawInput: trimmedString(item.prompt) || tool,
      input: collabInput,
    }
  }

  return undefined
}

function resolveCompletedToolTitle(input: {
  itemType: string
  item: JsonRecord
  toolPart: ActiveToolPart
}) {
  if (input.toolPart.tool === "bash") {
    return trimmedString(input.item.command) || "Command"
  }

  if (
    input.itemType === "mcpToolCall" ||
    input.itemType === "dynamicToolCall"
  ) {
    return trimmedString(input.item.tool) || input.toolPart.tool
  }

  if (input.itemType === "webSearch") {
    return "Web Search"
  }

  if (input.itemType === "imageView") {
    return "Image View"
  }

  if (input.itemType === "imageGeneration") {
    return "Image Generation"
  }

  if (input.itemType === "fileChange") {
    return "File Change"
  }

  return input.toolPart.tool
}

function resolveAgentMessagePhase(item: JsonRecord): AgentMessagePhase {
  const phase = trimmedString(item.phase)
  if (phase === "commentary") {
    return "commentary"
  }
  if (phase === "final_answer") {
    return "final_answer"
  }
  return "unknown"
}

export class CodexTurnProjector {
  readonly completion: Promise<CodexTurnOutcome>
  readonly #turn: ActiveTurn
  readonly #emit: (event: TranscriptEventDraft) => void

  constructor(
    identity: CodexTurnIdentity,
    threadId: string,
    emit: (event: TranscriptEventDraft) => void,
  ) {
    this.#emit = emit
    let settle: (outcome: CodexTurnOutcome) => void = () => undefined
    this.completion = new Promise<CodexTurnOutcome>((resolve) => {
      settle = resolve
    })
    this.#turn = {
      identity,
      threadId,
      startedAt: Date.now(),
      nextTranscriptContentIndex: 0,
      assistantItemCreated: false,
      transcriptItemStarted: false,
      transcriptCompleted: false,
      transcriptStartedParts: new Set(),
      transcriptCompletedParts: new Set(),
      transcriptPartContentIndexes: new Map(),
      transcriptPartBlocks: new Map(),
      transcriptPartFields: new Map(),
      assistantText: "",
      answerPartId: CODEX_FINAL_TEXT_PART_ID,
      commentaryText: new Map(),
      agentMessagePhases: new Map(),
      planText: new Map(),
      reasoningText: new Map(),
      toolParts: new Map(),
      retriedByCodex: false,
      settle: (outcome) => settle(outcome),
    }
  }

  get threadId(): string {
    return this.#turn.threadId
  }

  get turnId(): string | undefined {
    return this.#turn.turnId
  }

  bindTurnId(turnId: string) {
    this.#turn.turnId = turnId
  }

  matches(threadId: string, turnId: string): boolean {
    return (
      this.#turn.threadId === threadId &&
      (this.#turn.turnId === undefined || this.#turn.turnId === turnId)
    )
  }

  fail(error: string) {
    this.#turn.settle({
      status: "failed",
      error,
      interrupted: false,
      contextLengthExceeded: false,
      providerTransient: false,
    })
  }

  resolveTurn(params: JsonRecord): ActiveTurn | undefined {
    const locator = resolveTurnLocator(params)
    if (
      locator.turnId &&
      this.#turn.turnId &&
      locator.turnId !== this.#turn.turnId
    )
      return undefined
    if (locator.threadId && locator.threadId !== this.#turn.threadId)
      return undefined
    return locator.turnId || locator.threadId ? this.#turn : undefined
  }

  emit(event: TranscriptEventDraft) {
    this.#emit(event)
  }

  transcriptTurnID(turn: ActiveTurn) {
    return `turn:${turn.identity.runId}`
  }

  transcriptEventID(turn: ActiveTurn, suffix: string) {
    return makeTranscriptEventID(
      `codex:${this.transcriptTurnID(turn)}:${suffix}`,
    )
  }

  async emitTranscriptItemStarted(turn: ActiveTurn) {
    if (turn.transcriptItemStarted) return
    turn.transcriptItemStarted = true
    await this.emitStream(turn, {
      type: "item.started",
      eventID: this.transcriptEventID(turn, "item.codex-assistant.started"),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      itemID: makeItemID("codex-assistant"),
      itemType: "assistant_message",
      itemIndex: 1,
      role: "assistant",
      metadata: buildAssistantItemMetadata({
        createdAt: turn.startedAt,
        cwd: turn.identity.cwd,
      }),
      createdAt: makeIsoTimestamp(new Date(turn.startedAt).toISOString()),
    })
  }

  async emitAssistantItemMetadataUpdated(
    turn: ActiveTurn,
    input: {
      completedAt?: number
      error?: string
    },
  ) {
    const updatedAt = input.completedAt ?? Date.now()
    await this.emitStream(turn, {
      type: "item.metadata.updated",
      eventID: this.transcriptEventID(
        turn,
        `item.codex-assistant.metadata.${updatedAt}`,
      ),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      itemID: makeItemID("codex-assistant"),
      metadata: buildAssistantItemMetadata({
        createdAt: turn.startedAt,
        completedAt: input.completedAt,
        cwd: turn.identity.cwd,
        ...(input.error ? { error: input.error } : {}),
      }),
      updatedAt: makeIsoTimestamp(new Date(updatedAt).toISOString()),
    })
  }

  async ensureTranscriptPart(
    turn: ActiveTurn,
    input: {
      id: string
      partType: PartType
      role: "answer" | "step" | "reasoning" | "tool"
      audience: "user" | "debug"
      format: "markdown" | "json"
      contentIndex: number
      startedAt?: number
      fields?: Partial<Record<TranscriptPartFieldName, string>>
    },
  ) {
    if (turn.transcriptStartedParts.has(input.id)) return
    await this.emitTranscriptItemStarted(turn)
    turn.transcriptStartedParts.add(input.id)
    const fields = this.transcriptPartFields(turn, input.id)
    for (const field of ["text", "input", "output", "metadata"] as const) {
      const value = input.fields?.[field]
      if (value !== undefined) fields.set(field, value)
    }
    await this.emitStream(turn, {
      type: "part.started",
      eventID: this.transcriptEventID(turn, `part.${input.id}.started`),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      itemID: makeItemID("codex-assistant"),
      partID: makePartID(input.id),
      partType: input.partType,
      partOrder: input.contentIndex,
      role: input.role,
      audience: input.audience,
      format: input.format,
      contentIndex: input.contentIndex,
      ...(fields.size > 0 ? { fields: Object.fromEntries(fields) } : {}),
      createdAt: makeIsoTimestamp(
        new Date(input.startedAt ?? turn.startedAt).toISOString(),
      ),
    })
  }

  transcriptPartFields(turn: ActiveTurn, partID: string) {
    const fields =
      turn.transcriptPartFields.get(partID) ??
      new Map<TranscriptPartFieldName, string>()
    turn.transcriptPartFields.set(partID, fields)
    return fields
  }

  setTranscriptField(
    turn: ActiveTurn,
    input: {
      partID: string
      field: Exclude<TranscriptPartFieldName, "text">
      value: string
    },
  ) {
    this.transcriptPartFields(turn, input.partID).set(input.field, input.value)
  }

  async emitTranscriptText(
    turn: ActiveTurn,
    input: {
      partID: string
      partType: PartType
      contentIndex: number
      text: string
      nextValue?: boolean
      close?: boolean
    },
  ) {
    if (turn.transcriptCompletedParts.has(input.partID)) return
    const state = turn.transcriptPartBlocks.get(input.partID) ?? {
      buffer: new CompletedBlockBuffer(),
      count: 0,
    }
    turn.transcriptPartBlocks.set(input.partID, state)
    const blocks = [
      ...(input.nextValue
        ? state.buffer.replace(input.text)
        : state.buffer.append(input.text)),
      ...(input.close ? state.buffer.close() : []),
    ]
    this.transcriptPartFields(turn, input.partID).set("text", state.buffer.text)
    for (const block of blocks) {
      const blockIndex = state.count
      state.count += 1
      await this.emitStream(turn, {
        type: "part.block.completed",
        eventID: this.transcriptEventID(
          turn,
          `part.${input.partID}.block.${blockIndex}`,
        ),
        turnID: makeTurnID(this.transcriptTurnID(turn)),
        itemID: makeItemID("codex-assistant"),
        partID: makePartID(input.partID),
        partType: input.partType,
        contentIndex: input.contentIndex,
        blockIndex,
        blockKind: block.kind,
        text: block.text,
        completedAt: makeIsoTimestamp(new Date().toISOString()),
      })
    }
  }

  async emitTranscriptPartCompleted(
    turn: ActiveTurn,
    input: {
      id: string
      partType: PartType
      contentIndex: number
      final: JsonRecord
      completedAt?: number
    },
  ) {
    if (turn.transcriptCompletedParts.has(input.id)) return
    const blocks = turn.transcriptPartBlocks.get(input.id)
    if (blocks) {
      await this.emitTranscriptText(turn, {
        partID: input.id,
        partType: input.partType,
        contentIndex: input.contentIndex,
        text: "",
        close: true,
      })
    }
    turn.transcriptCompletedParts.add(input.id)
    const fields = Object.fromEntries(this.transcriptPartFields(turn, input.id))
    await this.emitStream(turn, {
      type: "part.completed",
      eventID: this.transcriptEventID(turn, `part.${input.id}.completed`),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      itemID: makeItemID("codex-assistant"),
      partID: makePartID(input.id),
      fields,
      final: {
        ...input.final,
        fields,
      },
      completedAt: makeIsoTimestamp(
        new Date(input.completedAt ?? Date.now()).toISOString(),
      ),
    })
  }

  async emitTranscriptCompleted(
    turn: ActiveTurn,
    status: "completed" | "failed",
    completedAt: number,
  ) {
    if (turn.transcriptCompleted) return
    turn.transcriptCompleted = true
    await this.emitStream(turn, {
      type: "item.completed",
      eventID: this.transcriptEventID(turn, "item.codex-assistant.completed"),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      itemID: makeItemID("codex-assistant"),
      completedAt: makeIsoTimestamp(new Date(completedAt).toISOString()),
    })
    await this.emitStream(turn, {
      type: "turn.completed",
      eventID: this.transcriptEventID(turn, "turn.completed"),
      turnID: makeTurnID(this.transcriptTurnID(turn)),
      status,
      completedAt: makeIsoTimestamp(new Date(completedAt).toISOString()),
    })
  }

  async ensureAssistantItem(turn: ActiveTurn) {
    if (turn.assistantItemCreated) return
    turn.assistantItemCreated = true
    await this.emitTranscriptItemStarted(turn)
  }

  async ensureAnswerTextPart(turn: ActiveTurn, itemId: string) {
    if (turn.answerItemId !== undefined && turn.answerItemId !== itemId) {
      await this.completeAnswerTextPart(turn)
      turn.answerPartId = `${CODEX_FINAL_TEXT_PART_ID}-${itemId}`
      turn.assistantText = ""
    }
    turn.answerItemId = itemId
    await this.ensureAssistantItem(turn)
    const contentIndex = transcriptContentIndexForPart(turn, turn.answerPartId)
    await this.ensureTranscriptPart(turn, {
      id: turn.answerPartId,
      partType: "text",
      role: "answer",
      audience: "user",
      format: "markdown",
      contentIndex,
      startedAt: turn.startedAt,
    })
    return contentIndex
  }

  async completeAnswerTextPart(turn: ActiveTurn, completedAt?: number) {
    await this.emitTranscriptPartCompleted(turn, {
      id: turn.answerPartId,
      partType: "text",
      contentIndex: transcriptContentIndexForPart(turn, turn.answerPartId),
      ...(completedAt === undefined ? {} : { completedAt }),
      final: {
        id: turn.answerPartId,
        itemID: "codex-assistant",
        type: "text",
        text: turn.assistantText,
      },
    })
  }

  async ensureCommentaryTextPart(
    turn: ActiveTurn,
    itemId: string,
  ): Promise<void> {
    await this.ensureAssistantItem(turn)
    const partID = commentaryPartId(itemId)
    const contentIndex = transcriptContentIndexForPart(turn, partID)
    await this.ensureTranscriptPart(turn, {
      id: partID,
      partType: "text",
      role: "step",
      audience: "user",
      format: "markdown",
      contentIndex,
      startedAt: turn.startedAt,
      fields: {
        metadata: `${JSON.stringify(buildCommentaryTextMetadata(itemId))}\n`,
      },
    })
  }

  async emitStream(
    _turn: ActiveTurn,
    event: TranscriptEventDraft,
  ): Promise<void> {
    this.emit(event)
  }

  async recordTerminalInteraction(params: JsonRecord) {
    const turn = this.resolveTurn(params)
    const commandId = trimmedString(params.itemId)
    if (!turn || !commandId) return
    await this.ensureAssistantItem(turn)
    let interaction = 1
    while (
      turn.transcriptStartedParts.has(`tool-${commandId}-stdin-${interaction}`)
    )
      interaction += 1
    const callID = `${commandId}-stdin-${interaction}`
    const partId = `tool-${callID}`
    const contentIndex = transcriptContentIndexForPart(turn, partId)
    const stdin = rawString(params.stdin) ?? ""
    const at = Date.now()
    await this.ensureTranscriptPart(turn, {
      id: partId,
      partType: "tool_call",
      role: "tool",
      audience: "user",
      format: "json",
      contentIndex,
      startedAt: at,
    })
    const final = {
      id: partId,
      itemID: "codex-assistant",
      type: "tool",
      contentIndex,
      callID,
      tool: CODEX_TERMINAL_INPUT_TOOL,
      state: {
        status: "completed",
        input: {
          session_id: trimmedString(params.processId) ?? "",
          chars: stdin,
        },
        output: "",
        title: stdin === "" ? "Terminal poll" : "Terminal input",
        metadata: { command: commandId },
        time: { start: at, end: at },
      },
    }
    this.setTranscriptField(turn, {
      partID: partId,
      field: "metadata",
      value: `${JSON.stringify(final)}\n`,
    })
    await this.emitTranscriptPartCompleted(turn, {
      id: partId,
      partType: "tool_call",
      contentIndex,
      final,
      completedAt: at,
    })
  }

  handleNotification(method: string, rawParams: JsonValue | undefined) {
    return Effect.runPromise(
      Effect.tryPromise(() => this.projectNotification(method, rawParams)).pipe(
        Effect.catch((failure) =>
          Effect.sync(() =>
            this.fail(
              `Codex could not project ${method}: ${String(failure.cause)}`,
            ),
          ),
        ),
      ),
    )
  }

  private async projectNotification(
    method: string,
    rawParams: JsonValue | undefined,
  ) {
    const params = asRecord(rawParams)

    if (method === CODEX_TERMINAL_INTERACTION) {
      await this.recordTerminalInteraction(params)
      return
    }

    if (method === "item/agentMessage/delta") {
      const turn = this.resolveTurn(params)
      if (!turn) return
      const itemId = trimmedString(params.itemId) || "agent-message"
      const delta = rawString(params.delta) || ""
      if (delta.length === 0) {
        return
      }

      const phase = turn.agentMessagePhases.get(itemId) || "unknown"
      if (phase === "commentary") {
        turn.commentaryText.set(
          itemId,
          `${turn.commentaryText.get(itemId) || ""}${delta}`,
        )
        const partID = commentaryPartId(itemId)
        const contentIndex = transcriptContentIndexForPart(turn, partID)
        await this.ensureCommentaryTextPart(turn, itemId)
        await this.emitTranscriptText(turn, {
          partID,
          partType: "text",
          contentIndex,
          text: delta,
        })
        return
      }

      const contentIndex = await this.ensureAnswerTextPart(turn, itemId)
      turn.assistantText += delta
      await this.emitTranscriptText(turn, {
        partID: turn.answerPartId,
        partType: "text",
        contentIndex,
        text: delta,
      })
      return
    }

    if (
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta" ||
      method === "item/plan/delta"
    ) {
      const turn = this.resolveTurn(params)
      if (!turn) return
      await this.ensureAssistantItem(turn)
      const itemId = trimmedString(params.itemId) || "reasoning"
      const delta = rawString(params.delta) || ""
      const target =
        method === "item/plan/delta" ? turn.planText : turn.reasoningText
      target.set(itemId, `${target.get(itemId) || ""}${delta}`)
      const partID = `${method === "item/plan/delta" ? "plan" : "reasoning"}-${itemId}`
      const contentIndex = transcriptContentIndexForPart(turn, partID)
      await this.ensureTranscriptPart(turn, {
        id: partID,
        partType: "reasoning_summary",
        role: "reasoning",
        audience: "debug",
        format: "markdown",
        contentIndex,
        startedAt: turn.startedAt,
      })
      await this.emitTranscriptText(turn, {
        partID,
        partType: "reasoning_summary",
        contentIndex,
        text: delta,
      })
      return
    }

    if (
      method === "item/commandExecution/outputDelta" ||
      method === "item/fileChange/outputDelta"
    ) {
      const turn = this.resolveTurn(params)
      if (!turn) {
        return
      }
      const itemId = trimmedString(params.itemId)
      const delta = rawString(params.delta) || ""
      if (!itemId || !delta) {
        return
      }
      const toolPart = turn.toolParts.get(itemId)
      if (toolPart) {
        toolPart.outputText += delta
      }
      return
    }

    if (method === "item/started") {
      const item = asRecord(params.item)
      const turn = this.resolveTurn(params)
      if (!turn) return
      const itemId = trimmedString(item.id)
      if (!itemId) {
        return
      }

      const itemType = trimmedString(item.type)
      if (itemType === "agentMessage") {
        const phase = resolveAgentMessagePhase(item)
        turn.agentMessagePhases.set(itemId, phase)
        if (phase === "commentary") {
          await this.ensureCommentaryTextPart(turn, itemId)
        } else {
          await this.ensureAssistantItem(turn)
        }
        return
      }

      await this.ensureAssistantItem(turn)

      const descriptor = buildToolDescriptor(item)
      if (!descriptor) {
        return
      }

      const partId = `tool-${itemId}`
      const toolPart: ActiveToolPart = {
        partId,
        contentIndex: transcriptContentIndexForPart(turn, partId),
        startTime: Date.now(),
        tool: descriptor.tool,
        rawInput: descriptor.rawInput,
        input: descriptor.input,
        outputText: "",
      }
      turn.toolParts.set(itemId, toolPart)
      const pendingToolPart = {
        id: toolPart.partId,
        itemID: "codex-assistant",
        type: "tool",
        contentIndex: toolPart.contentIndex,
        callID: itemId,
        tool: toolPart.tool,
        state: {
          status: "pending",
          input: toolPart.input,
          raw: toolPart.rawInput,
        },
      }
      await this.ensureTranscriptPart(turn, {
        id: toolPart.partId,
        partType: "tool_call",
        role: "tool",
        audience: "user",
        format: "json",
        contentIndex: toolPart.contentIndex,
        startedAt: toolPart.startTime,
        fields: { metadata: `${JSON.stringify(pendingToolPart)}\n` },
      })
      return
    }

    if (method === "item/completed") {
      const item = asRecord(params.item)
      const turn = this.resolveTurn(params)
      if (!turn) return
      const itemId = trimmedString(item.id)
      const itemType = trimmedString(item.type)
      if (!itemId || !itemType) {
        return
      }

      if (itemType === "agentMessage") {
        const phase =
          turn.agentMessagePhases.get(itemId) || resolveAgentMessagePhase(item)
        const text = rawString(item.text) || ""
        if (phase === "commentary") {
          if (turn.assistantText) return
          const commentaryText = text || turn.commentaryText.get(itemId) || ""
          if (commentaryText) {
            turn.commentaryText.set(itemId, commentaryText)
            const partID = commentaryPartId(itemId)
            const contentIndex = transcriptContentIndexForPart(turn, partID)
            await this.ensureCommentaryTextPart(turn, itemId)
            await this.emitTranscriptText(turn, {
              partID,
              partType: "text",
              contentIndex,
              text: commentaryText,
              nextValue: true,
            })
            await this.emitTranscriptPartCompleted(turn, {
              id: partID,
              partType: "text",
              contentIndex,
              final: {
                id: partID,
                itemID: "codex-assistant",
                type: "text",
                text: commentaryText,
                metadata: buildCommentaryTextMetadata(itemId),
              },
            })
          }
          return
        }

        if (text && (!turn.assistantText || turn.answerItemId !== itemId)) {
          const contentIndex = await this.ensureAnswerTextPart(turn, itemId)
          turn.assistantText = text
          await this.emitTranscriptText(turn, {
            partID: turn.answerPartId,
            partType: "text",
            contentIndex,
            text,
            nextValue: true,
          })
          await this.completeAnswerTextPart(turn)
        }
        return
      }

      if (
        itemType === "commandExecution" ||
        itemType === "fileChange" ||
        itemType === "mcpToolCall" ||
        itemType === "dynamicToolCall" ||
        itemType === "webSearch" ||
        itemType === "imageView" ||
        itemType === "imageGeneration" ||
        itemType === "collabToolCall"
      ) {
        const toolPart = turn.toolParts.get(itemId)
        if (!toolPart) {
          return
        }
        const output = buildToolSummary({
          item,
          activeTool: toolPart,
        })
        const exitCode =
          typeof item.exitCode === "number" ? item.exitCode : undefined
        const failed =
          trimmedString(item.status)?.toLowerCase().includes("fail") === true ||
          trimmedString(item.status)?.toLowerCase().includes("error") ===
            true ||
          item.success === false ||
          (typeof exitCode === "number" && exitCode !== 0)
        const completedAt = Date.now()
        const toolMetadata: MutableJsonRecord = {}
        if (item.status !== undefined) toolMetadata.status = item.status
        if (exitCode !== undefined) toolMetadata.exitCode = exitCode
        const finalToolPart = asRecord(
          decodeJson({
            id: toolPart.partId,
            itemID: "codex-assistant",
            type: "tool",
            contentIndex: toolPart.contentIndex,
            callID: itemId,
            tool: toolPart.tool,
            state: failed
              ? {
                  status: "error",
                  input: toolPart.input,
                  error: output || "Codex action failed.",
                  metadata: toolMetadata,
                  time: {
                    start: toolPart.startTime,
                    end: completedAt,
                  },
                }
              : {
                  status: "completed",
                  input: toolPart.input,
                  output,
                  title: resolveCompletedToolTitle({
                    itemType,
                    item,
                    toolPart,
                  }),
                  metadata: toolMetadata,
                  time: {
                    start: toolPart.startTime,
                    end: completedAt,
                  },
                },
          }),
        )
        this.setTranscriptField(turn, {
          partID: toolPart.partId,
          field: "output",
          value: output,
        })
        this.setTranscriptField(turn, {
          partID: toolPart.partId,
          field: "metadata",
          value: `${JSON.stringify(finalToolPart)}\n`,
        })
        await this.emitTranscriptPartCompleted(turn, {
          id: toolPart.partId,
          partType: "tool_call",
          contentIndex: toolPart.contentIndex,
          final: finalToolPart,
          completedAt,
        })
      }
      return
    }

    if (method === "error") {
      const turn = this.resolveTurn(params)
      const turnError = decodeTurnError(params.error)
      if (turn && params.willRetry === true) turn.retriedByCodex = true
      if (turn && turnError && params.willRetry !== true) {
        turn.turnError = turnError
      }
      return
    }

    if (method === "turn/completed") {
      const turnInfo = asRecord(params.turn)
      const turn = this.resolveTurn(params)
      if (!turn) {
        return
      }

      const turnStatus = trimmedString(turnInfo.status)
      const turnError = decodeTurnError(turnInfo.error) ?? turn.turnError
      const errorMessage =
        turnError?.message || turnError?.additionalDetails || undefined
      const finalError =
        errorMessage ||
        (turnStatus === "failed"
          ? "Codex turn failed."
          : turnStatus === "interrupted"
            ? "Codex turn was interrupted."
            : undefined)
      const completedAt = Date.now()
      await this.ensureAssistantItem(turn)
      if (turn.assistantText) {
        const contentIndex = transcriptContentIndexForPart(
          turn,
          turn.answerPartId,
        )
        await this.ensureTranscriptPart(turn, {
          id: turn.answerPartId,
          partType: "text",
          role: "answer",
          audience: "user",
          format: "markdown",
          contentIndex,
          startedAt: turn.startedAt,
        })
        await this.emitTranscriptText(turn, {
          partID: turn.answerPartId,
          partType: "text",
          contentIndex,
          text: turn.assistantText,
          nextValue: true,
        })
        await this.completeAnswerTextPart(turn, completedAt)
      }
      for (const [itemId, text] of turn.commentaryText) {
        if (!text) continue
        const partID = commentaryPartId(itemId)
        const contentIndex = transcriptContentIndexForPart(turn, partID)
        await this.emitTranscriptPartCompleted(turn, {
          id: partID,
          partType: "text",
          contentIndex,
          completedAt,
          final: {
            id: partID,
            itemID: "codex-assistant",
            type: "text",
            text,
            metadata: buildCommentaryTextMetadata(itemId),
          },
        })
      }
      for (const [itemId, text] of turn.reasoningText) {
        if (!text) continue
        const partID = `reasoning-${itemId}`
        const contentIndex = transcriptContentIndexForPart(turn, partID)
        await this.emitTranscriptPartCompleted(turn, {
          id: partID,
          partType: "reasoning_summary",
          contentIndex,
          completedAt,
          final: {
            id: partID,
            itemID: "codex-assistant",
            type: "reasoning",
            text,
          },
        })
      }
      for (const [itemId, text] of turn.planText) {
        if (!text) continue
        const partID = `plan-${itemId}`
        const contentIndex = transcriptContentIndexForPart(turn, partID)
        await this.emitTranscriptPartCompleted(turn, {
          id: partID,
          partType: "reasoning_summary",
          contentIndex,
          completedAt,
          final: {
            id: partID,
            itemID: "codex-assistant",
            type: "reasoning",
            text,
          },
        })
      }
      await this.emitAssistantItemMetadataUpdated(turn, {
        completedAt,
        ...(finalError ? { error: finalError } : {}),
      })
      await this.emitTranscriptCompleted(
        turn,
        finalError ? "failed" : "completed",
        completedAt,
      )

      turn.settle(
        finalError
          ? {
              status: "failed",
              error: finalError,
              interrupted: turnStatus === "interrupted",
              contextLengthExceeded: isContextLengthExceededError({
                codexErrorInfo: turnError?.codexErrorInfo,
              }),
              providerTransient:
                turnStatus === "failed" &&
                failedTransientlyByCodex({
                  codexErrorInfo: turnError?.codexErrorInfo,
                  retriedByCodex: turn.retriedByCodex,
                }),
            }
          : { status: "succeeded", text: turn.assistantText.trim() },
      )
    }
  }
}

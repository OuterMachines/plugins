import { toolArgumentText } from "@outer/plugin-helpers/channels/app-socket"
import {
  CHANNEL_MESSAGE_RETRY_EVERY_MS,
  type ChannelMessageOutcome,
  type ChannelMessageTry,
  channelFileUnfetched,
  channelMessageAgain,
  channelMessageTaken,
  channelMessageUntakenText,
  makeChannelMessageRetry,
} from "@outer/plugin-helpers/channels/message-retry"
import type { QuestionLocationValue } from "@outer/plugin-helpers/channels/interaction-form"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import { Database } from "bun:sqlite"
import { spawn } from "@outer/process-environment/native"
import fs from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import {
  buildInteractionFormPrompt,
  buildInteractionSummary,
  buildPermissionOptionInstructions,
  type InteractionFormField,
  parseInteractionFormReply,
  parseInteractionPermissionOptionReply,
  resolveInteractionFormFields,
} from "@outer/plugin-helpers/channels/interaction-form"
import {
  type OuterChannelDeliveryRoute,
  outerChannelDeliveryMetadata,
  outerChannelDeliveryRouteFromMetadata,
} from "@outer/sdk/apps"
import {
  Effect,
  Context as EffectContext,
  Layer,
  Predicate,
  Schema,
} from "effect"
import {
  extractIMessageChatGuid,
  normalizeIMessageChatGuid,
  normalizeIMessageSenderId,
  type PendingIMessagePairing,
  readIMessageAccessState,
  readPendingIMessagePairings,
  replacePendingIMessagePairing,
  upsertPendingIMessagePairing,
} from "../access.js"
import { makeIMessageMessagePayload } from "../ingress.js"
import {
  IMessageAppSocketService,
  type IMessageAppSocketServiceApi,
} from "./app-socket-service.js"
import { IMessageServerConfig, type IMessageServerConfigApi } from "./config.js"
import { iMessageInteractionRequestNotificationSchema } from "./interaction-request-schema.js"
import {
  IMessageServerState,
  type IMessageServerStateStore,
} from "./state-service.js"

const ATTACHMENT_COPY_MAX_BYTES = 64 * 1024 * 1024

function safeAttachmentName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/gu, "-").slice(0, 80)
  return cleaned.replace(/^[.-]+/u, "").length > 0 ? cleaned : "attachment"
}

const StoredIMessageSchema = Schema.Struct({
  rowid: Schema.Number,
  chatType: Schema.Literals(["direct", "group"]),
  deliveryMode: Schema.Literals(["self", "approved_dm", "group"]),
  senderId: Schema.String,
  mentioned: Schema.Boolean,
})
type StoredIMessage = Schema.Schema.Type<typeof StoredIMessageSchema>

const APPLE_EPOCH_MS = 978307200000
const ECHO_WINDOW_MS = 15_000
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_HISTORY_LIMIT = 500
const SIGNATURE = "\nSent by Outer"
const POLL_INTERVAL_MS = 1_000
const NOT_YOURS_TO_ANSWER =
  "Only the person this asks can answer it, from a handle they linked."
const PERMISSION_REPLY_RE = /^\s*([A-Z0-9]{6})\s+(\d+)\s*$/i
const INTERACTION_DECISION_RE =
  /^\s*(submit|decline|cancel)\s+([A-Z0-9]{6})\s*$/i
const INTERACTION_VALUE_RE = /^\s*([A-Z0-9]{6})\s+([\s\S]+?)\s*$/i

const SEND_TEXT_SCRIPT = `on run argv
  tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)
end run`

const SEND_FILE_SCRIPT = `on run argv
  tell application "Messages" to send (POSIX file (item 1 of argv)) to chat id (item 2 of argv)
end run`

type ChatType = "direct" | "group"
type DeliveryMode = "self" | "approved_dm" | "group"

const MessageRowSchema = Schema.Struct({
  rowid: Schema.Number,
  guid: Schema.String,
  text: Schema.NullOr(Schema.String),
  attributedBody: Schema.NullOr(Schema.instanceOf(Buffer)),
  date: Schema.Number,
  is_from_me: Schema.Number,
  cache_has_attachments: Schema.Number,
  service: Schema.NullOr(Schema.String),
  handle_id: Schema.NullOr(Schema.String),
  chat_guid: Schema.String,
  chat_style: Schema.NullOr(Schema.Number),
  chat_name: Schema.NullOr(Schema.String),
})
type MessageRow = Schema.Schema.Type<typeof MessageRowSchema>
const decodeMessageRows = Schema.decodeUnknownSync(
  Schema.Array(MessageRowSchema),
)

const decodeAttachmentRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      filename: Schema.NullOr(Schema.String),
      mime_type: Schema.NullOr(Schema.String),
      transfer_name: Schema.NullOr(Schema.String),
    }),
  ),
)
const decodeWatermark = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.Struct({ max: Schema.NullOr(Schema.Number) })),
)
const decodeAddressRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ addr: Schema.String })),
)
const decodeGuidRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ guid: Schema.String })),
)
const decodeChatInfo = Schema.decodeUnknownSync(
  Schema.NullOr(
    Schema.Struct({
      display_name: Schema.NullOr(Schema.String),
      style: Schema.Number,
    }),
  ),
)
const decodeParticipantRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String })),
)
const decodeElicitationDecision = Schema.decodeUnknownSync(
  Schema.Literals(["submit", "decline", "cancel"]),
)

type IMessageDatabase = Pick<Database, "close" | "prepare">

type IMessageStatement = ReturnType<Database["prepare"]>

function imessageDeliveryRoute(row: MessageRow): OuterChannelDeliveryRoute {
  return {
    routeVersion: 1,
    appChannelId: "imessage",
    laneJid: `imessage:${row.chat_guid}`,
    replyToMessageId: row.guid,
  }
}

type PreparedQueries = {
  getWatermark: IMessageStatement
  poll: IMessageStatement
  row: IMessageStatement
  history: IMessageStatement
  chatsForHandle: IMessageStatement
  chatParticipants: IMessageStatement
  chatInfo: IMessageStatement
  attachments: IMessageStatement
  selfAddresses: IMessageStatement
}

type IMessageAppSocketRuntime = {
  readonly connectChannel: () => Promise<void>
  readonly close: () => Promise<void>
  readonly submitInboundMessage: (
    input: Parameters<IMessageAppSocketServiceApi["submitInboundMessage"]>[0],
  ) => Promise<void>
  readonly onOutboundMessage: IMessageAppSocketServiceApi["onOutboundMessage"]
  readonly onTypingIndicator: IMessageAppSocketServiceApi["onTypingIndicator"]
  readonly serveTools: (
    input: Parameters<IMessageAppSocketServiceApi["serveTools"]>[0],
  ) => Promise<void>
  readonly replyToInteraction: (
    input: Parameters<IMessageAppSocketServiceApi["replyToInteraction"]>[0],
  ) => Promise<void>
  readonly onInteractionRequest: IMessageAppSocketServiceApi["onInteractionRequest"]
  readonly onInteractionResolved: IMessageAppSocketServiceApi["onInteractionResolved"]
  readonly log: (
    level: "info" | "warning" | "error",
    data: string,
  ) => Promise<void>
}

type IMessageAttachment = {
  id: string
  kind:
    | "audio"
    | "image"
    | "video"
    | "document"
    | "sticker"
    | "location"
    | "contact"
    | "other"
  placeholder: string
  fileName?: string
  contentType?: string
  sizeBytes?: number
  path?: string
}

type IMessageServerDependencies = {
  readonly openDatabase?: (filePath: string) => IMessageDatabase
  readonly sendText?: (
    chatGuid: string,
    text: string,
  ) => string | null | Promise<string | null>
  readonly sendAttachment?: (
    chatGuid: string,
    filePath: string,
  ) => string | null | Promise<string | null>
  readonly startPolling?: boolean
  readonly now?: () => number
}

type PendingIMessageElicitation = {
  requestId: string
  token: string
  chatGuid: string
  message: string
  fields: InteractionFormField[]
  values: Record<
    string,
    string | string[] | boolean | number | QuestionLocationValue
  >
  fieldIndex: number
  meta?: unknown
}

type PendingIMessagePermission = {
  requestId: string
  token: string
  chatGuid: string
  asks: string
  options: Array<{
    id: string
    label: string
    description?: string
  }>
}

interface IMessageServerAppInstance {
  readonly state: IMessageServerStateStore
  readonly start: () => Promise<void>
  readonly shutdown: () => Promise<void>
  readonly pollOnce: () => Promise<void>
}

function caughtMessage(cause: unknown): string {
  return Predicate.isError(cause) ? cause.message : String(cause)
}

function requestAsks(request: {
  readonly title?: string
  readonly message: string
}): string {
  return JSON.stringify(request.title?.trim() || request.message.trim())
}

function formatLogDetails(details: Record<string, Schema.Json>): string {
  return JSON.stringify(details)
}

function appleDate(value: number): Date {
  return new Date(value / 1e6 + APPLE_EPOCH_MS)
}

function parseAttributedBody(blob: Buffer | null): string | null {
  if (!blob) {
    return null
  }

  let index = blob.indexOf("NSString")
  if (index < 0) {
    return null
  }
  index += "NSString".length

  while (index < blob.length && blob[index] !== 0x2b) {
    index += 1
  }
  if (index >= blob.length) {
    return null
  }
  index += 1

  if (index >= blob.length) {
    return null
  }
  let length = blob[index] ?? 0
  index += 1
  if (length === 0x81) {
    if (index + 2 > blob.length) return null
    length = blob.readUInt16LE(index)
    index += 2
  } else if (length === 0x82) {
    if (index + 4 > blob.length) return null
    length = blob.readUInt32LE(index)
    index += 4
  } else if (length === 0x83) {
    if (index + 8 > blob.length) return null
    const wide = blob.readBigUInt64LE(index)
    index += 8
    if (wide > BigInt(blob.length - index)) return null
    length = Number(wide)
  }

  if (length < 0 || index + length > blob.length) {
    return null
  }

  return blob.toString("utf8", index, index + length)
}

function expandTilde(value: string): string {
  return value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value
}

function inferAttachmentKind(input: {
  mimeType?: string | null
  fileName?: string | null
}):
  | "audio"
  | "image"
  | "video"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "other" {
  const mimeType = input.mimeType?.toLowerCase() || ""
  const service = path.extname(input.fileName || "").toLowerCase()

  if (mimeType.startsWith("image/")) return "image"
  if (mimeType.startsWith("video/")) return "video"
  if (mimeType.startsWith("audio/")) return "audio"
  if (
    service === ".jpg" ||
    service === ".jpeg" ||
    service === ".png" ||
    service === ".gif" ||
    service === ".webp" ||
    service === ".heic"
  ) {
    return "image"
  }
  if (
    service === ".mov" ||
    service === ".mp4" ||
    service === ".m4v" ||
    service === ".avi"
  ) {
    return "video"
  }
  if (
    service === ".mp3" ||
    service === ".m4a" ||
    service === ".wav" ||
    service === ".aac"
  ) {
    return "audio"
  }
  if (mimeType || service) {
    return "document"
  }
  return "other"
}

function attachmentPlaceholder(input: {
  kind:
    | "audio"
    | "image"
    | "video"
    | "document"
    | "sticker"
    | "location"
    | "contact"
    | "other"
  fileName?: string
}): string {
  if (input.kind === "audio") return "[Audio]"
  if (input.kind === "image") return "[Image]"
  if (input.kind === "video") return "[Video]"
  if (input.kind === "sticker") return "[Sticker]"
  if (input.kind === "location") return "[Location]"
  if (input.kind === "contact") return "[Contact]"
  if (input.kind === "document") {
    return input.fileName ? `[Document: ${input.fileName}]` : "[Document]"
  }
  return "[Attachment]"
}

function buildPairingMessage(pairCode: string, isReminder: boolean): string {
  const lead = isReminder ? "Still pending" : "Pairing required"
  return (
    `${lead}.\n\n` +
    `To pair, ask your Space in Outer to pair your iMessage with this code.\n\n` +
    `Pairing code: ${pairCode}`
  )
}

function messageText(row: MessageRow): string {
  return row.text ?? parseAttributedBody(row.attributedBody) ?? ""
}

function isMentioned(text: string, patterns: ReadonlyArray<string>): boolean {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(text)) {
        return true
      }
    } catch {
      // Ignore invalid user-supplied regexes.
    }
  }
  return false
}

function chunkMessage(
  text: string,
  limit: number,
  mode: "length" | "newline",
): string[] {
  if (text.length <= limit) {
    return [text]
  }

  const chunks: string[] = []
  let remaining = text
  while (remaining.length > limit) {
    let cut = limit
    if (mode === "newline") {
      const paragraph = remaining.lastIndexOf("\n\n", limit)
      const line = remaining.lastIndexOf("\n", limit)
      const space = remaining.lastIndexOf(" ", limit)
      cut =
        paragraph > limit / 2
          ? paragraph
          : line > limit / 2
            ? line
            : space > 0
              ? space
              : limit
    }

    chunks.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut).replace(/^\n+/, "")
  }

  if (remaining) {
    chunks.push(remaining)
  }
  return chunks
}

function echoKey(raw: string): string {
  return raw
    .replace(/\s*Sent by Outer\s*$/, "")
    .replace(/\u200d|[\ufe00-\ufe0f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 120)
}

function openDatabaseReadOnly(filePath: string): IMessageDatabase {
  return new Database(filePath, {
    readonly: true,
  })
}

function createPreparedQueries(database: IMessageDatabase): PreparedQueries {
  return {
    getWatermark: database.prepare("SELECT MAX(ROWID) AS max FROM message"),
    poll: database.prepare(`
      SELECT
        m.ROWID AS rowid,
        m.guid,
        m.text,
        m.attributedBody,
        m.date,
        m.is_from_me,
        m.cache_has_attachments,
        m.service,
        h.id AS handle_id,
        c.guid AS chat_guid,
        c.style AS chat_style,
        c.display_name AS chat_name
      FROM message m
      JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      JOIN chat c ON c.ROWID = cmj.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.ROWID > ?
      ORDER BY m.ROWID ASC
    `),
    row: database.prepare(`
      SELECT
        m.ROWID AS rowid,
        m.guid,
        m.text,
        m.attributedBody,
        m.date,
        m.is_from_me,
        m.cache_has_attachments,
        m.service,
        h.id AS handle_id,
        c.guid AS chat_guid,
        c.style AS chat_style,
        c.display_name AS chat_name
      FROM message m
      JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      JOIN chat c ON c.ROWID = cmj.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.ROWID = ?
      ORDER BY m.ROWID ASC
    `),
    history: database.prepare(`
      SELECT
        m.ROWID AS rowid,
        m.guid,
        m.text,
        m.attributedBody,
        m.date,
        m.is_from_me,
        m.cache_has_attachments,
        m.service,
        h.id AS handle_id,
        c.guid AS chat_guid,
        c.style AS chat_style,
        c.display_name AS chat_name
      FROM message m
      JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      JOIN chat c ON c.ROWID = cmj.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE LOWER(c.guid) = LOWER(?)
      ORDER BY m.date DESC
      LIMIT ?
    `),
    chatsForHandle: database.prepare(`
      SELECT DISTINCT c.guid AS guid
      FROM chat c
      JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
      JOIN handle h ON h.ROWID = chj.handle_id
      WHERE c.style = 45 AND LOWER(h.id) = ?
    `),
    chatParticipants: database.prepare(`
      SELECT DISTINCT h.id AS id
      FROM handle h
      JOIN chat_handle_join chj ON chj.handle_id = h.ROWID
      JOIN chat c ON c.ROWID = chj.chat_id
      WHERE LOWER(c.guid) = LOWER(?)
    `),
    chatInfo: database.prepare(`
      SELECT display_name, style
      FROM chat
      WHERE LOWER(guid) = LOWER(?)
      LIMIT 1
    `),
    attachments: database.prepare(`
      SELECT a.filename, a.mime_type, a.transfer_name
      FROM attachment a
      JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
      WHERE maj.message_id = ?
    `),
    selfAddresses: database.prepare(`
      SELECT DISTINCT account AS addr
      FROM message
      WHERE is_from_me = 1
        AND account IS NOT NULL
        AND account != ''
      LIMIT 50
    `),
  }
}

const OSASCRIPT_TIMEOUT_MS = 20_000
const OSASCRIPT_MAX_STDERR_BYTES = 16_384

function runOsascript(
  script: string,
  args: ReadonlyArray<string>,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    let stderr = ""
    const child = spawn("osascript", ["-", ...args], {
      env: Effect.runSync(
        makeRuntimeExecutableEnvironmentProjection({
          projectionClass: "managed_app",
          launchDeclaration: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        }),
      ),
      stdio: ["pipe", "ignore", "pipe"],
    })
    const finish = (result: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        // Ignore kill failures on already-exited child.
      }
      finish(`osascript timed out after ${OSASCRIPT_TIMEOUT_MS}ms`)
    }, OSASCRIPT_TIMEOUT_MS)
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < OSASCRIPT_MAX_STDERR_BYTES) {
        stderr += chunk.toString("utf8")
      }
    })
    child.on("error", (error) => {
      finish(error.message)
    })
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(null)
        return
      }
      finish(
        stderr.trim() ||
          `osascript exit ${code ?? (signal ? `signal ${signal}` : "unknown")}`,
      )
    })
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(script, "utf8")
  })
}

function defaultSendText(
  chatGuid: string,
  text: string,
): Promise<string | null> {
  return runOsascript(SEND_TEXT_SCRIPT, [text, chatGuid])
}

function defaultSendAttachment(
  chatGuid: string,
  filePath: string,
): Promise<string | null> {
  return runOsascript(SEND_FILE_SCRIPT, [filePath, chatGuid])
}

function createIMessageServerApp(input: {
  config: IMessageServerConfigApi
  appSocket: IMessageAppSocketRuntime
  state: IMessageServerStateStore
  dependencies?: IMessageServerDependencies
}): IMessageServerAppInstance {
  const now = input.dependencies?.now || (() => Date.now())
  const openDb = input.dependencies?.openDatabase || openDatabaseReadOnly
  const sendTextImpl = input.dependencies?.sendText || defaultSendText
  const sendAttachmentImpl =
    input.dependencies?.sendAttachment || defaultSendAttachment
  const shouldStartPolling = input.dependencies?.startPolling !== false

  let started = false
  let shuttingDown = false
  let pollTimer: NodeJS.Timeout | null = null
  let retryingTimer: NodeJS.Timeout | null = null
  let pollInFlight: Promise<void> | null = null
  let database: IMessageDatabase | null = null
  let queries: PreparedQueries | null = null
  let databaseOpenError: Error | null = null
  let lastDatabaseOpenErrorMessage: string | null = null
  let watermark = 0
  const selfAddresses = new Set<string>()
  const echo = new Map<string, number>()
  const pendingPermissions = new Map<string, PendingIMessagePermission>()
  const pendingElicitations = new Map<string, PendingIMessageElicitation>()
  const logInboundDecisions =
    process.env.OUTER_IMESSAGE_DEBUG_INBOUND === "1" ||
    process.env.OUTER_CHANNEL_DEBUG_LOGS === "1"

  const logInboundDecision = async (
    decision: string,
    row: MessageRow,
    details: Record<string, Schema.Json> = {},
  ) => {
    if (!logInboundDecisions) return
    await input.appSocket.log(
      "info",
      `iMessage inbound ${decision} ${formatLogDetails({
        rowid: row.rowid,
        messageId: row.guid,
        chatGuid: row.chat_guid || null,
        chatStyle: row.chat_style ?? null,
        service: row.service || null,
        isFromMe: row.is_from_me === 1,
        hasHandle: Boolean(row.handle_id),
        hasText: Boolean(messageText(row).trim()),
        hasAttachments: row.cache_has_attachments === 1,
        ...details,
      })}`,
    )
  }

  const buildDatabaseAccessError = (cause: unknown): Error =>
    new Error(
      `Unable to read ${input.config.chatDbPath}. Grant Full Disk Access to the process running Outer, then try again. ${caughtMessage(cause)}`,
    )

  const ensureDatabaseReady = async (): Promise<boolean> => {
    if (queries && database) {
      return true
    }

    try {
      database = openDb(input.config.chatDbPath)
      queries = createPreparedQueries(database)
      watermark = decodeWatermark(q().getWatermark.get() ?? null)?.max || 0

      selfAddresses.clear()
      for (const row of decodeAddressRows(q().selfAddresses.all())) {
        selfAddresses.add(normalizeIMessageSenderId(row.addr))
      }

      if (databaseOpenError) {
        await input.appSocket.log(
          "info",
          `Recovered iMessage database access for ${input.config.chatDbPath}`,
        )
      }
      databaseOpenError = null
      lastDatabaseOpenErrorMessage = null
      return true
    } catch (error) {
      try {
        database?.close()
      } catch {
        // Ignore cleanup failures when open only partially succeeded.
      }
      database = null
      queries = null
      selfAddresses.clear()

      databaseOpenError = buildDatabaseAccessError(error)
      if (databaseOpenError.message !== lastDatabaseOpenErrorMessage) {
        lastDatabaseOpenErrorMessage = databaseOpenError.message
        await input.appSocket.log("warning", databaseOpenError.message)
      }
      return false
    }
  }

  const pollOnceInner = async () => {
    if (shuttingDown || !(await ensureDatabaseReady())) {
      return
    }

    const rows = decodeMessageRows(q().poll.all(watermark))
    for (const row of rows) {
      if (shuttingDown) break
      watermark = row.rowid
      try {
        await handleInboundRow(row)
      } catch (error) {
        await input.appSocket.log(
          "warning",
          `Failed to process iMessage row ${row.guid}: ${caughtMessage(error)}`,
        )
      }
    }
  }

  const pollOnce = async () => {
    if (pollInFlight) {
      await pollInFlight
      return
    }
    const run = pollOnceInner().finally(() => {
      if (pollInFlight === run) {
        pollInFlight = null
      }
    })
    pollInFlight = run
    await run
  }

  const loadAccessState = () =>
    readIMessageAccessState(input.config.accessFilePath)

  const pruneEchoes = () => {
    const cutoff = now() - ECHO_WINDOW_MS
    for (const [key, timestamp] of echo.entries()) {
      if (timestamp < cutoff) {
        echo.delete(key)
      }
    }
  }

  const trackEcho = (chatGuid: string, key: string) => {
    pruneEchoes()
    echo.set(
      `${normalizeIMessageChatGuid(chatGuid)}\u0000${echoKey(key)}`,
      now(),
    )
  }

  const consumeEcho = (chatGuid: string, key: string): boolean => {
    pruneEchoes()
    const mapKey = `${normalizeIMessageChatGuid(chatGuid)}\u0000${echoKey(key)}`
    const timestamp = echo.get(mapKey)
    if (typeof timestamp !== "number") {
      return false
    }
    echo.delete(mapKey)
    return now() - timestamp <= ECHO_WINDOW_MS
  }

  const q = (): PreparedQueries => {
    if (!queries) {
      throw (
        databaseOpenError ||
        new Error("iMessage server queries are not initialized")
      )
    }
    return queries
  }

  const normalizeToolChatGuid = (chatJid?: string): string => {
    const chatGuid = extractIMessageChatGuid(chatJid || "")
    if (!chatGuid) {
      throw new Error(`Invalid iMessage chat JID: ${chatJid || "(empty)"}`)
    }
    return chatGuid
  }

  const collectSelfChatGuids = (): string[] => {
    if (!queries) {
      return []
    }

    const result = new Set<string>()
    for (const address of selfAddresses) {
      const rows = decodeGuidRows(q().chatsForHandle.all(address))
      for (const row of rows) {
        result.add(row.guid)
      }
    }
    return Array.from(result).sort()
  }

  const resolveAllowedChatGuids = (): string[] => {
    const accessState = loadAccessState()
    const allowed = new Set<string>()

    if (queries) {
      for (const chatGuid of collectSelfChatGuids()) {
        allowed.add(chatGuid)
      }

      for (const senderId of accessState.allowFrom) {
        const rows = decodeGuidRows(q().chatsForHandle.all(senderId))
        for (const row of rows) {
          allowed.add(row.guid)
        }
      }
    }

    for (const chatGuid of Object.keys(accessState.groups)) {
      allowed.add(chatGuid)
    }

    return Array.from(allowed).sort((left, right) =>
      normalizeIMessageChatGuid(left).localeCompare(
        normalizeIMessageChatGuid(right),
      ),
    )
  }

  const assertAllowedChatGuid = (chatGuid: string) => {
    const normalized = normalizeIMessageChatGuid(chatGuid)
    const allowed = new Set(
      resolveAllowedChatGuids().map((entry) =>
        normalizeIMessageChatGuid(entry),
      ),
    )
    if (!allowed.has(normalized)) {
      throw new Error(
        `chat ${chatGuid} is not available to this iMessage space`,
      )
    }
  }

  const assertSendable = (filePath: string) => {
    let realPath: string
    let stateRoot: string
    try {
      realPath = fs.realpathSync(filePath)
      stateRoot = fs.realpathSync(input.config.userDataDir)
    } catch {
      throw new Error(
        `Refusing to send inaccessible iMessage file: ${filePath}`,
      )
    }
    const stat = fs.statSync(realPath)
    if (!stat.isFile()) {
      throw new Error(`Refusing to send non-regular iMessage file: ${filePath}`)
    }
    if (
      realPath === stateRoot ||
      realPath.startsWith(`${stateRoot}${path.sep}`)
    ) {
      throw new Error(`Refusing to send iMessage plugin state: ${filePath}`)
    }
  }

  const sendText = async (chatGuid: string, text: string): Promise<void> => {
    const error = await Promise.resolve(sendTextImpl(chatGuid, text))
    if (error) {
      throw new Error(error)
    }
    trackEcho(chatGuid, text)
  }

  const sendAttachment = async (
    chatGuid: string,
    filePath: string,
  ): Promise<void> => {
    const error = await Promise.resolve(sendAttachmentImpl(chatGuid, filePath))
    if (error) {
      throw new Error(error)
    }
    trackEcho(chatGuid, "\u0000att")
  }

  const createPairing = async (inputRow: MessageRow, senderId: string) => {
    const existing =
      readPendingIMessagePairings(input.config.userDataDir).find(
        (pairing) => normalizeIMessageSenderId(pairing.senderId) === senderId,
      ) || null

    if (existing) {
      if ((existing.replies || 0) >= 2) {
        return
      }

      const updated: PendingIMessagePairing = {
        ...existing,
        chatGuid: inputRow.chat_guid,
        replies: (existing.replies || 0) + 1,
      }
      replacePendingIMessagePairing({
        userDataDir: input.config.userDataDir,
        pairing: updated,
      })
      await logInboundDecision("pairing-reminder", inputRow, {
        senderId,
        replies: updated.replies || 0,
      })
      await sendText(
        inputRow.chat_guid,
        buildPairingMessage(updated.code, true),
      )
      return
    }

    const pending = readPendingIMessagePairings(input.config.userDataDir)
    if (pending.length >= 3) {
      await logInboundDecision("ignored", inputRow, {
        reason: "pairing_limit_reached",
        senderId,
      })
      return
    }

    const pairing = upsertPendingIMessagePairing({
      userDataDir: input.config.userDataDir,
      senderId,
      chatGuid: inputRow.chat_guid,
      now: new Date(now()),
      replies: 1,
    })
    await logInboundDecision("pairing-created", inputRow, {
      senderId,
    })
    await sendText(inputRow.chat_guid, buildPairingMessage(pairing.code, false))
  }

  const attachmentsDir = path.join(input.config.userDataDir, "attachments")

  const copiedAttachment = (
    messageGuid: string,
    index: number,
    source: string | undefined,
    fileName: string | undefined,
  ): string | undefined => {
    if (source === undefined) return undefined
    try {
      if (fs.statSync(source).size > ATTACHMENT_COPY_MAX_BYTES) return undefined
      const target = path.join(
        attachmentsDir,
        `${safeAttachmentName(messageGuid)}-${index + 1}-${safeAttachmentName(fileName ?? path.basename(source))}`,
      )
      fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 })
      fs.copyFileSync(source, target)
      return target
    } catch (cause) {
      void input.appSocket.log(
        "warning",
        `iMessage attachment ${index + 1} of message ${messageGuid} was not copied for Outer: ${caughtMessage(cause)}`,
      )
      return undefined
    }
  }

  const buildAttachments = (messageRow: MessageRow): IMessageAttachment[] => {
    const rows = decodeAttachmentRows(q().attachments.all(messageRow.rowid))
    return rows.map((row, index) => {
      const candidatePath = row.filename ? expandTilde(row.filename) : undefined
      const fileName =
        row.transfer_name?.trim() ||
        (candidatePath ? path.basename(candidatePath) : undefined)
      const kind = inferAttachmentKind({
        mimeType: row.mime_type,
        fileName,
      })

      let sizeBytes: number | undefined
      if (candidatePath) {
        try {
          sizeBytes = fs.statSync(candidatePath).size
        } catch {
          sizeBytes = undefined
        }
      }

      return {
        id: `${messageRow.guid}:${index}`,
        kind,
        placeholder: attachmentPlaceholder({
          kind,
          fileName,
        }),
        fileName: fileName || undefined,
        contentType: row.mime_type || undefined,
        sizeBytes: typeof sizeBytes === "number" ? sizeBytes : undefined,
        path: candidatePath || undefined,
      }
    })
  }

  const renderConversationHeader = (chatGuid: string): string => {
    const info = decodeChatInfo(q().chatInfo.get(chatGuid) ?? null)
    const participants = decodeParticipantRows(
      q().chatParticipants.all(chatGuid),
    ).map((entry) => entry.id)
    const participantLabel = participants.length
      ? participants.join(", ")
      : chatGuid

    if (info?.style === 43) {
      const namedPrefix = info.display_name ? `"${info.display_name}" ` : ""
      return `=== Group ${namedPrefix}(${participantLabel}) ===`
    }

    return `=== DM with ${participantLabel} ===`
  }

  const renderConversation = (chatGuid: string, rows: MessageRow[]): string => {
    const lines = [renderConversationHeader(chatGuid)]
    let lastDay = ""
    for (const row of rows) {
      const date = appleDate(row.date)
      const day = date.toDateString()
      if (day !== lastDay) {
        lines.push(`-- ${day} --`)
        lastDay = day
      }

      const hhmm = date.toTimeString().slice(0, 5)
      const who = row.is_from_me ? "me" : row.handle_id || "unknown"
      const attachmentLabel =
        row.cache_has_attachments === 1 ? " [attachment]" : ""
      const text = messageText(row).replace(/[\r\n]+/g, " ⏎ ")
      lines.push(`[${hhmm}] ${who}: ${text}${attachmentLabel}`)
    }
    return lines.join("\n")
  }

  const emitInboundMessage = async (inputMessage: {
    row: MessageRow
    chatType: ChatType
    deliveryMode: DeliveryMode
    senderId: string
    mentioned: boolean
  }) => {
    await Effect.runPromise(
      retry.handle(inputMessage.row.guid, {
        rowid: inputMessage.row.rowid,
        chatType: inputMessage.chatType,
        deliveryMode: inputMessage.deliveryMode,
        senderId: inputMessage.senderId,
        mentioned: inputMessage.mentioned,
      }),
    )
  }

  const deliverStoredMessage = async (
    item: StoredIMessage,
    at: ChannelMessageTry,
  ): Promise<ChannelMessageOutcome> => {
    const row = decodeMessageRows(q().row.all(item.rowid))[0]
    if (row === undefined) return channelMessageTaken
    const found = buildAttachments(row)
    const copies = found.map((attachment, index) =>
      copiedAttachment(row.guid, index, attachment.path, attachment.fileName),
    )
    const removeCopies = () => {
      for (const copy of copies)
        if (copy !== undefined) fs.rmSync(copy, { force: true })
    }
    const uncopied = found.flatMap((attachment, index) =>
      copies[index] === undefined
        ? [attachment.fileName ?? attachment.placeholder]
        : [],
    )
    if (uncopied.length > 0 && !at.last) {
      removeCopies()
      return channelMessageAgain(
        `iMessage's file could not be fetched from the Messages library: ${uncopied.join(", ")}`,
      )
    }
    const attachments = found.map(({ path: _library, ...described }, index) =>
      copies[index] === undefined
        ? {
            ...described,
            placeholder: channelFileUnfetched(
              described.placeholder,
              "iMessage",
            ),
          }
        : described,
    )
    const handed = attachments.map((described, index) => {
      const copy = copies[index]
      return copy === undefined ? described : { ...described, path: copy }
    })
    const missing = attachments
      .filter((_, index) => copies[index] === undefined)
      .map((attachment) => attachment.placeholder)
    try {
      await submitWithAttachments({
        row,
        chatType: item.chatType,
        deliveryMode: item.deliveryMode,
        senderId: item.senderId,
        mentioned: item.mentioned,
        attachments,
        handed,
        missing,
      })
    } finally {
      removeCopies()
    }
    return channelMessageTaken
  }

  const retryFile = path.join(input.config.userDataDir, "pending-messages.json")
  const retry = Effect.runSync(
    makeChannelMessageRetry({
      label: "iMessage message",
      itemSchema: StoredIMessageSchema,
      store: {
        load: Effect.sync(() =>
          fs.existsSync(retryFile) ? fs.readFileSync(retryFile, "utf8") : null,
        ),
        save: (text) =>
          Effect.sync(() => {
            fs.mkdirSync(path.dirname(retryFile), { recursive: true })
            fs.writeFileSync(`${retryFile}.next`, text)
            fs.renameSync(`${retryFile}.next`, retryFile)
          }),
      },
      attempt: (item, at) =>
        Effect.promise(() => deliverStoredMessage(item, at)),
      untaken: (item, reason) =>
        Effect.promise(async () => {
          if (item.deliveryMode === "group" && !item.mentioned) return false
          const row = decodeMessageRows(q().row.all(item.rowid))[0]
          if (row === undefined) return false
          await sendText(row.chat_guid, channelMessageUntakenText(reason))
          return true
        }),
      log: (level, text) =>
        Effect.promise(() => input.appSocket.log(level, text)),
    }),
  )

  const submitWithAttachments = async (inputMessage: {
    row: MessageRow
    chatType: ChatType
    deliveryMode: DeliveryMode
    senderId: string
    mentioned: boolean
    attachments: IMessageAttachment[]
    handed: IMessageAttachment[]
    missing: string[]
  }) => {
    const attachments = inputMessage.attachments
    const text = messageText(inputMessage.row)
    const content = text.trim()
      ? [text.trim(), ...inputMessage.missing].join("\n")
      : attachments.map((attachment) => attachment.placeholder).join(" ")
    const route = imessageDeliveryRoute(inputMessage.row)
    const occurredAt = appleDate(inputMessage.row.date).toISOString()
    const ingress = makeIMessageMessagePayload({
      actorId: inputMessage.senderId,
      chatGuid: inputMessage.row.chat_guid,
      service: inputMessage.row.service ?? "unknown",
      deliveryMode: inputMessage.deliveryMode,
      kind: inputMessage.chatType,
      mentioned: inputMessage.mentioned,
      mentionHandle: inputMessage.mentioned ? "Outer" : undefined,
      externalEventId: inputMessage.row.guid,
      text: content,
      spaceId: input.config.spaceId,
      attachments: attachments.length > 0 ? attachments : undefined,
      reply: {
        ...route,
        appChannelId: "imessage",
      },
    })

    await input.appSocket.submitInboundMessage({
      chatJid: route.laneJid,
      chatType: inputMessage.chatType,
      message: {
        id: inputMessage.row.guid,
        content,
        timestamp: occurredAt,
        sender: inputMessage.senderId,
        senderName: inputMessage.senderId,
        attachments:
          inputMessage.handed.length > 0 ? inputMessage.handed : undefined,
      },
      metadata: {
        ...outerChannelDeliveryMetadata(
          {
            chatType: inputMessage.chatType,
            deliveryMode: inputMessage.deliveryMode,
            timestamp: occurredAt,
            messageId: inputMessage.row.guid,
            senderId: inputMessage.senderId,
            senderName: inputMessage.senderId,
            content,
            chatName: inputMessage.row.chat_name || undefined,
            attachments: attachments.length > 0 ? attachments : undefined,
          },
          route,
        ),
        ingress,
      },
    })
    await logInboundDecision("submitted", inputMessage.row, {
      chatType: inputMessage.chatType,
      deliveryMode: inputMessage.deliveryMode,
      senderId: inputMessage.senderId,
      contentLength: content.length,
      attachmentCount: attachments.length,
    })
  }

  const answerFromChat = async (
    reply: Parameters<IMessageAppSocketRuntime["replyToInteraction"]>[0],
    asks: string,
  ) => {
    try {
      await input.appSocket.replyToInteraction(reply)
      return true
    } catch (error) {
      await input.appSocket.log(
        "info",
        `iMessage answer to ${asks} was not taken: ${caughtMessage(error)}`,
      )
      return false
    }
  }

  const buildQuestionText = (inputValue: {
    token: string
    presentation: {
      readonly title?: string
      readonly message: string
      readonly options?: ReadonlyArray<{
        readonly id: string
        readonly label: string
        readonly description?: string
      }>
    }
  }) => {
    const lines = [`Outer question [${inputValue.token}]`]
    if (inputValue.presentation.title?.trim()) {
      lines.push(inputValue.presentation.title.trim())
    }
    if (inputValue.presentation.message.trim()) {
      lines.push(inputValue.presentation.message.trim())
    }

    const options = inputValue.presentation.options || []
    if (options.length > 0) {
      lines.push("")
      lines.push(
        buildPermissionOptionInstructions({
          token: inputValue.token,
          options,
        }),
      )
    }

    return lines.join("\n")
  }

  const sendQuestionToChat = async (inputRequest: {
    requestId: string
    chatJid: string
    presentation: {
      readonly title?: string
      readonly message: string
      readonly options?: ReadonlyArray<{
        readonly id: string
        readonly label: string
        readonly description?: string
      }>
    }
  }) => {
    const chatGuid = normalizeToolChatGuid(inputRequest.chatJid)
    try {
      assertAllowedChatGuid(chatGuid)
    } catch (error) {
      await input.appSocket.log(
        "warning",
        `Permission request ${requestAsks(inputRequest.presentation)} could not be routed to ${inputRequest.chatJid}: ${caughtMessage(error)}`,
      )
      return
    }

    const token = input.state.getOrCreatePermissionToken(inputRequest.requestId)
    input.state.rememberPermissionRequestTarget(
      inputRequest.requestId,
      chatGuid,
    )
    pendingPermissions.set(inputRequest.requestId, {
      requestId: inputRequest.requestId,
      token,
      chatGuid,
      asks: requestAsks(inputRequest.presentation),
      options: (inputRequest.presentation.options || []).map((option) => ({
        id: option.id,
        label: option.label,
        description: option.description || undefined,
      })),
    })
    const text = buildQuestionText({
      token,
      presentation: inputRequest.presentation,
    })

    try {
      await sendText(chatGuid, text)
    } catch (error) {
      await input.appSocket.log(
        "warning",
        `Failed to relay permission request ${requestAsks(inputRequest.presentation)}: ${caughtMessage(error)}`,
      )
    }
  }

  const sendElicitationRequestToChat = async (inputRequest: {
    requestId: string
    chatJid: string
    message: string
    question: unknown
    meta?: unknown
  }) => {
    const chatGuid = normalizeToolChatGuid(inputRequest.chatJid)
    try {
      assertAllowedChatGuid(chatGuid)
    } catch (error) {
      await input.appSocket.log(
        "warning",
        `Elicitation request ${requestAsks(inputRequest)} could not be routed to ${inputRequest.chatJid}: ${caughtMessage(error)}`,
      )
      return
    }

    const token = input.state.getOrCreatePermissionToken(inputRequest.requestId)
    input.state.rememberPermissionRequestTarget(
      inputRequest.requestId,
      chatGuid,
    )

    const resolved = resolveInteractionFormFields(inputRequest.question)
    if (!resolved.supported) {
      const reason =
        "reason" in resolved
          ? resolved.reason
          : "Unsupported elicitation schema."
      pendingElicitations.delete(inputRequest.requestId)
      await sendText(
        chatGuid,
        `Outer request [${token}] could not be completed in iMessage.\n\n${reason}`,
      ).catch(() => undefined)
      void token
      await input.appSocket.replyToInteraction({
        kind: "elicitation",
        requestId: inputRequest.requestId,
        decision: "cancel",
      })
      return
    }

    const pending: PendingIMessageElicitation = {
      requestId: inputRequest.requestId,
      token,
      chatGuid,
      message: inputRequest.message,
      fields: resolved.fields,
      values: {},
      fieldIndex: 0,
      meta: inputRequest.meta,
    }
    pendingElicitations.set(inputRequest.requestId, pending)

    if (pending.fields.length === 0) {
      await sendText(
        chatGuid,
        [
          `Outer request [${token}]`,
          inputRequest.message.trim(),
          "",
          `Reply "submit ${token}" to continue, "decline ${token}" to refuse, or "cancel ${token}" to cancel.`,
        ].join("\n"),
      )
      return
    }

    await sendText(
      chatGuid,
      buildInteractionFormPrompt({
        token,
        message: inputRequest.message,
        field: pending.fields[0]!,
        index: 0,
        total: pending.fields.length,
      }),
    )
  }

  const handlePermissionReply = async (inputRow: MessageRow, text: string) => {
    const match = PERMISSION_REPLY_RE.exec(text)
    if (!match) {
      return false
    }

    const token = match[1]!.toUpperCase()
    const requestId = input.state.resolvePermissionRequestId(token)
    if (!requestId) {
      await sendText(inputRow.chat_guid, `No pending request matches ${token}.`)
      return true
    }

    const targetChatGuid = input.state.getPermissionRequestTarget(requestId)
    if (
      targetChatGuid &&
      normalizeIMessageChatGuid(targetChatGuid) !==
        normalizeIMessageChatGuid(inputRow.chat_guid)
    ) {
      await sendText(
        inputRow.chat_guid,
        `Request ${token} must be answered from the routed chat.`,
      )
      return true
    }

    const pending = pendingPermissions.get(requestId)
    if (!pending) {
      return false
    }
    const parsed = parseInteractionPermissionOptionReply(
      pending.options,
      match[2] || "",
    )
    if (!parsed.ok) {
      await sendText(
        inputRow.chat_guid,
        "error" in parsed ? parsed.error : "Invalid option.",
      )
      return true
    }

    const answered = await answerFromChat(
      {
        kind: "question",
        requestId,
        optionId: parsed.option.id,
        presser: normalizeIMessageSenderId(inputRow.handle_id ?? ""),
      },
      pending.asks,
    )
    if (!answered) {
      await sendText(inputRow.chat_guid, NOT_YOURS_TO_ANSWER)
      return true
    }
    pendingPermissions.delete(requestId)
    input.state.clearPermissionRequest(requestId)
    await sendText(inputRow.chat_guid, `Selected ${parsed.option.label}.`)
    return true
  }

  const handleElicitationReply = async (inputRow: MessageRow, text: string) => {
    const decisionMatch = INTERACTION_DECISION_RE.exec(text)
    if (decisionMatch) {
      const token = decisionMatch[2]!.toUpperCase()
      const requestId = input.state.resolvePermissionRequestId(token)
      if (!requestId) {
        await sendText(
          inputRow.chat_guid,
          `No pending request matches ${token}.`,
        )
        return true
      }

      const pending = pendingElicitations.get(requestId)
      if (!pending) {
        return false
      }

      const targetChatGuid = input.state.getPermissionRequestTarget(requestId)
      if (
        targetChatGuid &&
        normalizeIMessageChatGuid(targetChatGuid) !==
          normalizeIMessageChatGuid(inputRow.chat_guid)
      ) {
        await sendText(
          inputRow.chat_guid,
          `Request ${token} must be answered from the routed chat.`,
        )
        return true
      }

      const decision = decodeElicitationDecision(
        decisionMatch[1]?.toLowerCase(),
      )
      if (decision === "submit" && pending.fieldIndex < pending.fields.length) {
        await sendText(
          inputRow.chat_guid,
          `Request ${token} still needs more fields. Reply with "${token} <value>" for the current field.`,
        )
        return true
      }

      const answered = await answerFromChat(
        {
          kind: "elicitation",
          requestId,
          decision,
          content: decision === "submit" ? pending.values : undefined,
          meta: pending.meta,
          presser: normalizeIMessageSenderId(inputRow.handle_id ?? ""),
        },
        requestAsks(pending),
      )
      if (!answered) {
        await sendText(inputRow.chat_guid, NOT_YOURS_TO_ANSWER)
        return true
      }
      pendingElicitations.delete(requestId)
      input.state.clearPermissionRequest(requestId)
      await sendText(
        inputRow.chat_guid,
        decision === "submit"
          ? `Submitted ${token} to Outer.`
          : decision === "decline"
            ? `Declined ${token}.`
            : `Canceled ${token}.`,
      )
      return true
    }

    const valueMatch = INTERACTION_VALUE_RE.exec(text)
    if (!valueMatch) {
      return false
    }

    const token = valueMatch[1]!.toUpperCase()
    const requestId = input.state.resolvePermissionRequestId(token)
    if (!requestId) {
      return false
    }

    const pending = pendingElicitations.get(requestId)
    if (!pending) {
      return false
    }

    const targetChatGuid = input.state.getPermissionRequestTarget(requestId)
    if (
      targetChatGuid &&
      normalizeIMessageChatGuid(targetChatGuid) !==
        normalizeIMessageChatGuid(inputRow.chat_guid)
    ) {
      await sendText(
        inputRow.chat_guid,
        `Request ${token} must be answered from the routed chat.`,
      )
      return true
    }

    const field = pending.fields[pending.fieldIndex]
    if (!field) {
      await sendText(
        inputRow.chat_guid,
        `Request ${token} is ready. Reply "submit ${token}" to continue.`,
      )
      return true
    }

    const senderId = normalizeIMessageSenderId(inputRow.handle_id ?? "")
    const accessState = loadAccessState()
    if (
      !selfAddresses.has(senderId) &&
      !accessState.allowFrom.includes(senderId)
    ) {
      await sendText(inputRow.chat_guid, NOT_YOURS_TO_ANSWER)
      return true
    }

    const parsed = parseInteractionFormReply(field, valueMatch[2] || "")
    if (!parsed.ok) {
      const message =
        "error" in parsed ? parsed.error : "Invalid elicitation response."
      await sendText(inputRow.chat_guid, message)
      await sendText(
        inputRow.chat_guid,
        buildInteractionFormPrompt({
          token,
          message: pending.message,
          field,
          index: pending.fieldIndex,
          total: pending.fields.length,
        }),
      )
      return true
    }

    pending.values[field.key] = parsed.value
    pending.fieldIndex += 1

    const nextField = pending.fields[pending.fieldIndex]
    if (nextField) {
      await sendText(
        inputRow.chat_guid,
        buildInteractionFormPrompt({
          token,
          message: pending.message,
          field: nextField,
          index: pending.fieldIndex,
          total: pending.fields.length,
        }),
      )
      return true
    }

    await sendText(
      inputRow.chat_guid,
      buildInteractionSummary({
        token,
        message: pending.message,
        fields: pending.fields,
        values: pending.values,
      }),
    )
    return true
  }

  const handleInboundRow = async (row: MessageRow) => {
    if (row.is_from_me === 1) {
      return
    }

    if (!row.chat_guid || !row.handle_id) {
      await logInboundDecision("ignored", row, {
        reason: !row.chat_guid ? "missing_chat_guid" : "missing_sender_handle",
      })
      return
    }

    if (!loadAccessState().allowSms && row.service !== "iMessage") {
      await logInboundDecision("ignored", row, {
        reason: "sms_disabled",
      })
      return
    }

    if (row.chat_style !== 43 && row.chat_style !== 45) {
      await logInboundDecision("ignored", row, {
        reason: "unsupported_chat_style",
      })
      return
    }

    const senderId = normalizeIMessageSenderId(row.handle_id)
    const normalizedChatGuid = normalizeIMessageChatGuid(row.chat_guid)
    const attachments =
      row.cache_has_attachments === 1 ? buildAttachments(row) : []
    const text = messageText(row)
    if (!text.trim() && attachments.length === 0) {
      await logInboundDecision("ignored", row, {
        reason: "empty_message",
        senderId,
      })
      return
    }

    const isSelfChat = row.chat_style === 45 && selfAddresses.has(senderId)
    if (isSelfChat && consumeEcho(row.chat_guid, text || "\u0000att")) {
      await logInboundDecision("ignored", row, {
        reason: "outbound_echo",
        senderId,
      })
      return
    }

    const accessState = loadAccessState()

    if (isSelfChat) {
      if (
        (await handlePermissionReply(row, text)) ||
        (await handleElicitationReply(row, text))
      ) {
        await logInboundDecision("interaction-reply", row, { senderId })
        return
      }
      await emitInboundMessage({
        row,
        chatType: "direct",
        deliveryMode: "self",
        senderId,
        mentioned: true,
      })
      return
    }

    if (row.chat_style === 45) {
      if (accessState.allowFrom.includes(senderId)) {
        if (
          (await handlePermissionReply(row, text)) ||
          (await handleElicitationReply(row, text))
        ) {
          await logInboundDecision("interaction-reply", row, { senderId })
          return
        }
        await emitInboundMessage({
          row,
          chatType: "direct",
          deliveryMode: "approved_dm",
          senderId,
          mentioned: true,
        })
        return
      }

      if (accessState.dmPolicy === "pairing") {
        await createPairing(row, senderId)
      }
      return
    }

    const groupPolicy = accessState.groups[normalizedChatGuid]
    if (!groupPolicy) {
      await logInboundDecision("ignored", row, {
        reason: "group_not_allowed",
        senderId,
        normalizedChatGuid,
      })
      return
    }

    if (
      groupPolicy.allowFrom &&
      groupPolicy.allowFrom.length > 0 &&
      !groupPolicy.allowFrom.includes(senderId)
    ) {
      await logInboundDecision("ignored", row, {
        reason: "sender_not_allowed",
        senderId,
        normalizedChatGuid,
      })
      return
    }

    if (
      (await handlePermissionReply(row, text)) ||
      (await handleElicitationReply(row, text))
    ) {
      await logInboundDecision("interaction-reply", row, { senderId })
      return
    }

    const mentioned = isMentioned(text, accessState.mentionPatterns)
    if (groupPolicy.requireMention && !mentioned) {
      await logInboundDecision("ignored", row, {
        reason: "mention_required",
        senderId,
        normalizedChatGuid,
      })
      return
    }

    await emitInboundMessage({
      row,
      chatType: "group",
      deliveryMode: "group",
      senderId,
      mentioned,
    })
  }

  return {
    state: input.state,
    start: async () => {
      if (started) {
        return
      }
      started = true

      input.appSocket.onInteractionRequest(async (request) => {
        const notification = Schema.decodeUnknownSync(
          iMessageInteractionRequestNotificationSchema,
        )({
          method: "notifications/outer/imessage/interaction_request",
          params: request,
        })
        if (notification.params.kind === "question") {
          await sendQuestionToChat({
            requestId: notification.params.requestId,
            chatJid: notification.params.chatJid,
            presentation: notification.params.presentation,
          })
          return
        }

        await sendElicitationRequestToChat({
          requestId: notification.params.requestId,
          chatJid: notification.params.chatJid,
          message: notification.params.presentation.message,
          question: notification.params.payload.question,
          meta: notification.params.payload.meta,
        })
      })

      input.appSocket.onInteractionResolved((resolution) => {
        pendingPermissions.delete(resolution.requestId)
        pendingElicitations.delete(resolution.requestId)
        input.state.clearPermissionRequest(resolution.requestId)
      })

      input.appSocket.onOutboundMessage(async (message) => {
        const route = outerChannelDeliveryRouteFromMetadata(message.metadata)
        if (!route) {
          throw new Error(
            `iMessage outbound message ${message.id} requires route metadata`,
          )
        }
        const chatGuid = normalizeToolChatGuid(route.laneJid)
        assertAllowedChatGuid(chatGuid)

        const files = message.attachment?.path ? [message.attachment.path] : []
        const text = message.text || ""
        if (!text.trim() && files.length === 0) {
          throw new Error("reply requires text or at least one file")
        }

        for (const filePath of files) {
          assertSendable(filePath)
          const stats = fs.statSync(filePath)
          if (stats.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(
              `file too large: ${filePath} (${(stats.size / 1024 / 1024).toFixed(1)}MB, max 100MB)`,
            )
          }
        }

        const accessState = loadAccessState()
        const chunks =
          text.trim().length > 0
            ? chunkMessage(
                text,
                accessState.textChunkLimit,
                accessState.chunkMode,
              )
            : []
        if (accessState.appendSignature && chunks.length > 0) {
          chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}${SIGNATURE}`
        }

        for (const chunk of chunks) {
          await sendText(chatGuid, chunk)
        }

        for (const filePath of files) {
          await sendAttachment(chatGuid, filePath)
        }
      })

      await input.appSocket.serveTools({
        providerId: "imessage",
        displayName: "iMessage",
        tools: [
          {
            name: "reply",
            description: "Send a text iMessage reply into an available chat.",
            inputSchema: {
              type: "object",
              properties: {
                chatJid: { type: "string" },
                text: { type: "string" },
              },
              required: ["chatJid", "text"],
              additionalProperties: false,
            },
          },
          {
            name: "chat_messages",
            description:
              "Fetch recent iMessage history for this space's available chats.",
            inputSchema: {
              type: "object",
              properties: {
                chatJid: { type: "string" },
                limit: { type: "number" },
              },
              additionalProperties: false,
            },
          },
        ],
        handlers: {
          reply: async (args) => {
            const chatGuid = normalizeToolChatGuid(
              toolArgumentText(args.chatJid),
            )
            assertAllowedChatGuid(chatGuid)

            const text = typeof args.text === "string" ? args.text : ""

            if (!text.trim()) {
              throw new Error("reply requires text")
            }

            const accessState = loadAccessState()
            const chunks = chunkMessage(
              text,
              accessState.textChunkLimit,
              accessState.chunkMode,
            )
            if (accessState.appendSignature && chunks.length > 0) {
              chunks[chunks.length - 1] =
                `${chunks[chunks.length - 1]}${SIGNATURE}`
            }

            let sentCount = 0
            for (const chunk of chunks) {
              await sendText(chatGuid, chunk)
              sentCount += 1
            }

            return {
              content: [
                {
                  type: "text",
                  text: sentCount === 1 ? "sent" : `sent ${sentCount} parts`,
                },
              ],
            }
          },
          chat_messages: async (args) => {
            const requestedChatGuid =
              typeof args.chatJid === "string" && args.chatJid.trim()
                ? normalizeToolChatGuid(args.chatJid)
                : undefined
            const limit = Math.max(
              1,
              Math.min(
                typeof args.limit === "number" ? Math.trunc(args.limit) : 100,
                MAX_HISTORY_LIMIT,
              ),
            )

            const allowedChatGuids = resolveAllowedChatGuids()
            const normalizedAllowed = new Set(
              allowedChatGuids.map((entry) => normalizeIMessageChatGuid(entry)),
            )
            if (
              requestedChatGuid &&
              !normalizedAllowed.has(
                normalizeIMessageChatGuid(requestedChatGuid),
              )
            ) {
              throw new Error(
                `chat ${requestedChatGuid} is not available to this iMessage space`,
              )
            }

            const targets = requestedChatGuid
              ? [requestedChatGuid]
              : allowedChatGuids
            if (!(await ensureDatabaseReady())) {
              return {
                content: [
                  {
                    type: "text",
                    text:
                      databaseOpenError?.message ||
                      "(iMessage history is unavailable right now)",
                  },
                ],
              }
            }
            if (targets.length === 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: "(no available iMessage chats for this space)",
                  },
                ],
              }
            }

            const blocks: string[] = []
            for (const chatGuid of targets) {
              const rows = decodeMessageRows(
                q().history.all(chatGuid, limit),
              ).toReversed()
              if (rows.length === 0 && !requestedChatGuid) {
                continue
              }

              blocks.push(
                rows.length === 0
                  ? `${renderConversationHeader(chatGuid)}\n(no messages)`
                  : renderConversation(chatGuid, rows),
              )
            }

            return {
              content: [
                {
                  type: "text",
                  text:
                    blocks.length === 0 ? "(no messages)" : blocks.join("\n\n"),
                },
              ],
            }
          },
        },
      })

      fs.rmSync(attachmentsDir, { recursive: true, force: true })
      retryingTimer = setInterval(() => {
        void Effect.runPromise(retry.retryPending)
      }, CHANNEL_MESSAGE_RETRY_EVERY_MS)
      retryingTimer.unref?.()
      await input.appSocket.connectChannel()
      if (await ensureDatabaseReady()) {
        await input.appSocket.log(
          "info",
          `Watching iMessage database ${input.config.chatDbPath} (watermark=${watermark})`,
        )
      }

      if (shouldStartPolling) {
        pollTimer = setInterval(() => {
          void pollOnce()
        }, POLL_INTERVAL_MS)
        pollTimer.unref?.()
      }
    },
    pollOnce,
    shutdown: async () => {
      if (shuttingDown) {
        return
      }
      shuttingDown = true
      input.state.clearAll()
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (retryingTimer) {
        clearInterval(retryingTimer)
        retryingTimer = null
      }
      if (database) {
        try {
          database.close()
        } catch {
          // Ignore shutdown failures.
        }
        database = null
      }
      queries = null
      await input.appSocket.close().catch(() => undefined)
    },
  }
}

function createIMessageAppSocketRuntime(
  appSocket: IMessageAppSocketServiceApi,
): IMessageAppSocketRuntime {
  return {
    connectChannel: () => Effect.runPromise(appSocket.connectChannel()),
    close: () => Effect.runPromise(appSocket.close()),
    submitInboundMessage: (input) =>
      Effect.runPromise(
        appSocket.submitInboundMessage(input).pipe(Effect.asVoid),
      ),
    onOutboundMessage: appSocket.onOutboundMessage,
    onTypingIndicator: appSocket.onTypingIndicator,
    serveTools: (input) => Effect.runPromise(appSocket.serveTools(input)),
    replyToInteraction: (input) =>
      Effect.runPromise(appSocket.replyToInteraction(input)),
    onInteractionRequest: appSocket.onInteractionRequest,
    onInteractionResolved: appSocket.onInteractionResolved,
    log: (level, data) => Effect.runPromise(appSocket.log(level, data)),
  }
}

interface IMessageServerAppApi {
  readonly start: () => Effect.Effect<void, Error>
}

export class IMessageServerApp extends EffectContext.Service<
  IMessageServerApp,
  IMessageServerAppApi
>()("@outer/plugin-imessage/IMessageServerApp") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.gen(function* () {
        const config = yield* IMessageServerConfig
        const appSocket = yield* IMessageAppSocketService
        const state = yield* IMessageServerState

        const app = createIMessageServerApp({
          config,
          appSocket: createIMessageAppSocketRuntime(appSocket),
          state: state.store,
        })

        return {
          app,
          service: IMessageServerApp.of({
            start: () =>
              Effect.tryPromise({
                try: () => app.start(),
                catch: (cause) =>
                  Predicate.isError(cause) ? cause : new Error(String(cause)),
              }),
          }),
        }
      }),
      ({ app }) =>
        Effect.promise(async () => {
          try {
            await app.shutdown()
          } catch {
            // Ignore shutdown failures during process teardown.
          }
        }),
    ).pipe(Effect.map(({ service }) => service)),
  )
}

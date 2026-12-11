import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Schema, SchemaGetter } from "effect"
import { AnswerInSchema } from "@outer/plugin-helpers/conversation-front"

const DEFAULT_TEXT_CHUNK_LIMIT = 10_000
const PAIRING_TTL_MS = 60 * 60 * 1000
const IMESSAGE_ACCESS_FILE_NAME = "imessage-access.json"
const IMESSAGE_PENDING_PAIRINGS_FILE_NAME = "imessage-pending-pairings.json"

export function normalizeIMessageSenderId(senderId: string): string {
  const trimmed = senderId.trim().toLowerCase()
  return /^[a-z]:/i.test(trimmed) ? trimmed.slice(2) : trimmed
}

export function normalizeIMessageChatGuid(chatGuid: string): string {
  return chatGuid.trim().toLowerCase()
}

export function toIMessageChatJid(chatGuid: string): string {
  return `imessage:${chatGuid.trim()}`
}

export function extractIMessageChatGuid(chatJid: string): string | null {
  const trimmed = chatJid.trim()
  if (!trimmed.toLowerCase().startsWith("imessage:")) {
    return null
  }

  const chatGuid = trimmed.slice("imessage:".length).trim()
  return chatGuid || null
}

const nonEmptyTrimmedStringSchema = Schema.Trim.check(Schema.isMinLength(1))
const coercedPositiveIntegerSchema = Schema.Union([
  Schema.Number,
  Schema.NumberFromString,
]).check(Schema.isInt(), Schema.isGreaterThan(0))

const iMessageUserSettingsInputSchema = Schema.Struct({
  dmPolicy: Schema.optional(
    Schema.Literals(["allowlist", "pairing", "disabled"]),
  ),
  allowFrom: Schema.optional(Schema.Array(nonEmptyTrimmedStringSchema)),
  ownHandles: Schema.optional(Schema.Array(nonEmptyTrimmedStringSchema)),
  mentionPatterns: Schema.optional(Schema.Array(Schema.String)),
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        chatGuid: nonEmptyTrimmedStringSchema,
        requireMention: Schema.optional(Schema.Boolean),
        allowFrom: Schema.optional(Schema.Array(nonEmptyTrimmedStringSchema)),
      }),
    ),
  ),
  appendSignature: Schema.optional(Schema.Boolean),
  allowSms: Schema.optional(Schema.Boolean),
  textChunkLimit: Schema.optional(coercedPositiveIntegerSchema),
  chunkMode: Schema.optional(Schema.Literals(["length", "newline"])),
  answerIn: Schema.optional(AnswerInSchema),
})

const iMessageUserSettingsOutputSchema = Schema.Struct({
  dmPolicy: Schema.Literals(["allowlist", "pairing", "disabled"]),
  allowFrom: Schema.Array(Schema.String),
  ownHandles: Schema.Array(Schema.String),
  mentionPatterns: Schema.Array(Schema.String),
  groups: Schema.Array(
    Schema.Struct({
      chatGuid: Schema.String,
      requireMention: Schema.Boolean,
      allowFrom: Schema.Array(Schema.String),
    }),
  ),
  appendSignature: Schema.Boolean,
  allowSms: Schema.Boolean,
  textChunkLimit: Schema.Number,
  chunkMode: Schema.Literals(["length", "newline"]),
  answerIn: Schema.optional(AnswerInSchema),
})

export const iMessageUserSettingsSchema = iMessageUserSettingsInputSchema.pipe(
  Schema.decodeTo(iMessageUserSettingsOutputSchema, {
    decode: SchemaGetter.transform((value) => {
      const allowFrom = Array.from(
        new Set(
          (value.allowFrom || [])
            .map((entry) => normalizeIMessageSenderId(entry))
            .filter(Boolean),
        ),
      ).sort()

      const ownHandles = Array.from(
        new Set(
          (value.ownHandles || [])
            .map((entry) => normalizeIMessageSenderId(entry))
            .filter(Boolean),
        ),
      ).sort()

      const mentionPatterns = Array.from(
        new Set(
          (value.mentionPatterns || [])
            .map((entry) => entry.trim())
            .filter(Boolean),
        ),
      )

      const groupsByGuid = new Map<
        string,
        {
          chatGuid: string
          requireMention: boolean
          allowFrom: string[]
        }
      >()
      for (const group of value.groups || []) {
        const normalizedGuid = normalizeIMessageChatGuid(group.chatGuid)
        if (!normalizedGuid) {
          continue
        }

        groupsByGuid.set(normalizedGuid, {
          chatGuid: group.chatGuid.trim(),
          requireMention: group.requireMention !== false,
          allowFrom: Array.from(
            new Set(
              (group.allowFrom || [])
                .map((entry) => normalizeIMessageSenderId(entry))
                .filter(Boolean),
            ),
          ).sort(),
        })
      }

      return {
        dmPolicy: value.dmPolicy || "allowlist",
        allowFrom,
        ownHandles,
        mentionPatterns,
        groups: Array.from(groupsByGuid.values()).sort((left, right) =>
          normalizeIMessageChatGuid(left.chatGuid).localeCompare(
            normalizeIMessageChatGuid(right.chatGuid),
          ),
        ),
        appendSignature: value.appendSignature === true,
        allowSms: value.allowSms === true,
        textChunkLimit: Math.max(
          1,
          Math.min(
            value.textChunkLimit || DEFAULT_TEXT_CHUNK_LIMIT,
            DEFAULT_TEXT_CHUNK_LIMIT,
          ),
        ),
        chunkMode: value.chunkMode || "newline",
        ...(value.answerIn === undefined ? {} : { answerIn: value.answerIn }),
      }
    }),
    encode: SchemaGetter.transform((value) => value),
  }),
)

type IMessageUserSettings = Schema.Schema.Type<
  typeof iMessageUserSettingsSchema
>

const iMessageGroupAccessSchema = Schema.Struct({
  requireMention: Schema.Boolean,
  allowFrom: Schema.Array(Schema.String),
})

const iMessageAccessStateSchema = Schema.Struct({
  dmPolicy: Schema.Literals(["allowlist", "pairing", "disabled"]),
  allowFrom: Schema.Array(Schema.String),
  groups: Schema.Record(Schema.String, iMessageGroupAccessSchema),
  mentionPatterns: Schema.Array(Schema.String),
  appendSignature: Schema.Boolean,
  allowSms: Schema.Boolean,
  textChunkLimit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  chunkMode: Schema.Literals(["length", "newline"]),
})

type IMessageAccessState = Schema.Schema.Type<typeof iMessageAccessStateSchema>

const pendingPairingSchema = Schema.Struct({
  code: nonEmptyTrimmedStringSchema,
  senderId: nonEmptyTrimmedStringSchema,
  chatGuid: nonEmptyTrimmedStringSchema,
  createdAt: nonEmptyTrimmedStringSchema,
  expiresAt: nonEmptyTrimmedStringSchema,
  replies: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(0))),
})

export type PendingIMessagePairing = Schema.Schema.Type<
  typeof pendingPairingSchema
>

const pendingPairingsFileSchema = Schema.Struct({
  pairings: Schema.Array(pendingPairingSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
})

function ensureDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true })
}

function readJsonFile<S extends Schema.Decoder<unknown>>(
  filePath: string,
  schema: S,
  fallback: S["Type"],
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(
      JSON.parse(fs.readFileSync(filePath, "utf8")),
    )
  } catch {
    return fallback
  }
}

function writeJsonFile(filePath: string, value: Schema.Json): void {
  ensureDirectory(path.dirname(filePath))
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  fs.renameSync(tempPath, filePath)
}

export function getIMessagePluginFiles(userDataDir: string) {
  return {
    accessFilePath: path.join(userDataDir, IMESSAGE_ACCESS_FILE_NAME),
    pairingsFilePath: path.join(
      userDataDir,
      IMESSAGE_PENDING_PAIRINGS_FILE_NAME,
    ),
  }
}

export function parseIMessageUserSettings(
  input: unknown,
): IMessageUserSettings {
  return Schema.decodeUnknownSync(iMessageUserSettingsSchema)(input || {})
}

function buildIMessageAccessState(input: {
  userSettings: unknown
}): IMessageAccessState {
  const userSettings = parseIMessageUserSettings(input.userSettings)
  const groups = Object.fromEntries(
    userSettings.groups.map((group) => [
      normalizeIMessageChatGuid(group.chatGuid),
      {
        requireMention: group.requireMention,
        allowFrom: group.allowFrom,
      },
    ]),
  )

  return {
    dmPolicy: userSettings.dmPolicy,
    allowFrom: userSettings.allowFrom,
    groups,
    mentionPatterns: userSettings.mentionPatterns,
    appendSignature: userSettings.appendSignature,
    allowSms: userSettings.allowSms,
    textChunkLimit: userSettings.textChunkLimit,
    chunkMode: userSettings.chunkMode,
  }
}

export function writeIMessageAccessState(input: {
  userDataDir: string
  userSettings: unknown
}): IMessageAccessState {
  const files = getIMessagePluginFiles(input.userDataDir)
  const accessState = buildIMessageAccessState({
    userSettings: input.userSettings,
  })
  writeJsonFile(files.accessFilePath, accessState)
  return accessState
}

export function readIMessageAccessState(filePath: string): IMessageAccessState {
  return readJsonFile(filePath, iMessageAccessStateSchema, {
    dmPolicy: "allowlist",
    allowFrom: [],
    groups: {},
    mentionPatterns: [],
    appendSignature: false,
    allowSms: false,
    textChunkLimit: DEFAULT_TEXT_CHUNK_LIMIT,
    chunkMode: "newline",
  })
}

export function readPendingIMessagePairings(
  userDataDir: string,
): PendingIMessagePairing[] {
  const { pairingsFilePath } = getIMessagePluginFiles(userDataDir)
  const parsed = readJsonFile(pairingsFilePath, pendingPairingsFileSchema, {
    pairings: [],
  })
  const now = Date.now()
  return parsed.pairings.filter((pairing) => {
    const expiresAt = Date.parse(pairing.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > now
  })
}

function writePendingIMessagePairings(
  userDataDir: string,
  pairings: PendingIMessagePairing[],
): void {
  const { pairingsFilePath } = getIMessagePluginFiles(userDataDir)
  writeJsonFile(pairingsFilePath, { pairings })
}

function createPairingCode(): string {
  return randomBytes(3).toString("hex").toUpperCase()
}

export function upsertPendingIMessagePairing(input: {
  userDataDir: string
  senderId: string
  chatGuid: string
  now?: Date
  replies?: number
}): PendingIMessagePairing {
  const now = input.now || new Date()
  const senderId = normalizeIMessageSenderId(input.senderId)
  const chatGuid = input.chatGuid.trim()
  const pairings = readPendingIMessagePairings(input.userDataDir).filter(
    (pairing) => normalizeIMessageSenderId(pairing.senderId) !== senderId,
  )
  const pairing: PendingIMessagePairing = {
    code: createPairingCode(),
    senderId,
    chatGuid,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
    replies: Math.max(0, input.replies || 0),
  }
  pairings.push(pairing)
  writePendingIMessagePairings(input.userDataDir, pairings)
  return pairing
}

export function replacePendingIMessagePairing(input: {
  userDataDir: string
  pairing: PendingIMessagePairing
}): void {
  const pairings = readPendingIMessagePairings(input.userDataDir).filter(
    (entry) => entry.code !== input.pairing.code,
  )
  pairings.push(input.pairing)
  writePendingIMessagePairings(input.userDataDir, pairings)
}

export function consumePendingIMessagePairing(input: {
  userDataDir: string
  pairCode: string
}): PendingIMessagePairing | null {
  const pairCode = input.pairCode.trim().toUpperCase()
  const pairings = readPendingIMessagePairings(input.userDataDir)
  const pairing = pairings.find((entry) => entry.code === pairCode) || null
  if (!pairing) {
    return null
  }

  writePendingIMessagePairings(
    input.userDataDir,
    pairings.filter((entry) => entry.code !== pairCode),
  )
  return pairing
}

export function denyPendingIMessagePairing(input: {
  userDataDir: string
  pairCode: string
}): PendingIMessagePairing | null {
  return consumePendingIMessagePairing(input)
}

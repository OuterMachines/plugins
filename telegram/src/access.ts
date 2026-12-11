import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { TELEGRAM_RICH_MESSAGE_MAX_CHARS } from "#telegram/telegram-rich-message-constants"

const DEFAULT_CHUNK_LIMIT = TELEGRAM_RICH_MESSAGE_MAX_CHARS
const DEFAULT_DRAFT_UPDATE_INTERVAL_MS = 1_000
const PAIRING_TTL_MS = 15 * 60 * 1000
const TELEGRAM_ACCESS_FILE_NAME = "telegram-access.json"
const TELEGRAM_PENDING_PAIRINGS_FILE_NAME = "telegram-pending-pairings.json"
const TELEGRAM_DOWNLOADS_DIR_NAME = "telegram-downloads"
export const TELEGRAM_DEFAULT_API_ROOT = "https://api.telegram.org"

const nonEmptyTrimmedStringSchema = Schema.Trim.check(Schema.isMinLength(1))
const coercedPositiveIntegerSchema = Schema.Union([
  Schema.Number,
  Schema.NumberFromString,
]).check(Schema.isInt(), Schema.isGreaterThan(0))

const linkedAccountIdsSchema = Schema.Array(nonEmptyTrimmedStringSchema).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
)

const telegramLinkedSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
})

type TelegramLinkedSettings = Schema.Schema.Type<
  typeof telegramLinkedSettingsSchema
>

export function parseTelegramLinkedSettings(
  input: unknown,
): TelegramLinkedSettings {
  return Schema.decodeUnknownSync(telegramLinkedSettingsSchema)(input || {})
}

const telegramAccessSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
  ackReaction: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  chunkLimit: coercedPositiveIntegerSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHUNK_LIMIT)),
  ),
  draftUpdateIntervalMs: coercedPositiveIntegerSchema.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(DEFAULT_DRAFT_UPDATE_INTERVAL_MS),
    ),
  ),
})

export const telegramUserSettingsSchema = Schema.Struct({
  botToken: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  apiRoot: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  ...telegramAccessSettingsSchema.fields,
})

const telegramAccessStateSchema = Schema.Struct({
  pairedDmUserIds: Schema.Array(Schema.String),
  ackReaction: Schema.optional(Schema.String),
  chunkLimit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  draftUpdateIntervalMs: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThan(0),
  ),
})

type TelegramAccessState = Schema.Schema.Type<typeof telegramAccessStateSchema>

const pendingPairingSchema = Schema.Struct({
  code: Schema.String,
  userId: Schema.String,
  username: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
})

type PendingTelegramPairing = Schema.Schema.Type<typeof pendingPairingSchema>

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

const MAX_PENDING_PAIRINGS = 32

function writeJsonFile(filePath: string, value: Schema.Json): void {
  ensureDirectory(path.dirname(filePath))
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  fs.renameSync(tempPath, filePath)
}

export function getTelegramPluginFiles(userDataDir: string) {
  return {
    accessFilePath: path.join(userDataDir, TELEGRAM_ACCESS_FILE_NAME),
    pairingsFilePath: path.join(
      userDataDir,
      TELEGRAM_PENDING_PAIRINGS_FILE_NAME,
    ),
    downloadsDir: path.join(userDataDir, TELEGRAM_DOWNLOADS_DIR_NAME),
  }
}

function buildTelegramAccessState(input: {
  userSettings: unknown
}): TelegramAccessState {
  const userSettings = Schema.decodeUnknownSync(telegramAccessSettingsSchema)(
    input.userSettings || {},
  )

  return {
    pairedDmUserIds: Array.from(
      new Set([...userSettings.allowFrom, ...userSettings.ownUserIds]),
    ).sort(),
    ...(userSettings.ackReaction
      ? { ackReaction: userSettings.ackReaction }
      : {}),
    chunkLimit: userSettings.chunkLimit,
    draftUpdateIntervalMs: userSettings.draftUpdateIntervalMs,
  }
}

export function writeTelegramAccessState(input: {
  userDataDir: string
  userSettings: unknown
}): TelegramAccessState {
  const files = getTelegramPluginFiles(input.userDataDir)
  ensureDirectory(files.downloadsDir)
  const accessState = buildTelegramAccessState({
    userSettings: input.userSettings,
  })
  writeJsonFile(files.accessFilePath, accessState)
  return accessState
}

export function readTelegramAccessState(filePath: string): TelegramAccessState {
  return readJsonFile(filePath, telegramAccessStateSchema, {
    pairedDmUserIds: [],
    chunkLimit: DEFAULT_CHUNK_LIMIT,
    draftUpdateIntervalMs: DEFAULT_DRAFT_UPDATE_INTERVAL_MS,
  })
}

export function readPendingTelegramPairings(
  userDataDir: string,
): PendingTelegramPairing[] {
  const { pairingsFilePath } = getTelegramPluginFiles(userDataDir)
  const parsed = readJsonFile(pairingsFilePath, pendingPairingsFileSchema, {
    pairings: [],
  })
  const now = Date.now()
  return parsed.pairings.filter((pairing) => {
    const expiresAt = Date.parse(pairing.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > now
  })
}

function writePendingTelegramPairings(
  userDataDir: string,
  pairings: PendingTelegramPairing[],
): void {
  const { pairingsFilePath } = getTelegramPluginFiles(userDataDir)
  writeJsonFile(pairingsFilePath, {
    pairings,
  })
}

function createPairingCode(): string {
  return randomBytes(3).toString("hex").toUpperCase()
}

export function upsertPendingTelegramPairing(input: {
  userDataDir: string
  userId: string
  username: string
  now?: Date
}): PendingTelegramPairing {
  const now = input.now || new Date()
  const pairings = readPendingTelegramPairings(input.userDataDir).filter(
    (pairing) => pairing.userId !== input.userId,
  )
  const nextPairing: PendingTelegramPairing = {
    code: createPairingCode(),
    userId: input.userId,
    username: input.username,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
  }
  pairings.push(nextPairing)
  const bounded =
    pairings.length > MAX_PENDING_PAIRINGS
      ? pairings.slice(-MAX_PENDING_PAIRINGS)
      : pairings
  writePendingTelegramPairings(input.userDataDir, bounded)
  return nextPairing
}

export function consumePendingTelegramPairing(input: {
  userDataDir: string
  pairCode: string
}): PendingTelegramPairing | null {
  const normalizedCode = input.pairCode.trim().toUpperCase()
  if (!normalizedCode) {
    return null
  }

  const pairings = readPendingTelegramPairings(input.userDataDir)
  const match =
    pairings.find((pairing) => pairing.code === normalizedCode) || null
  if (!match) {
    return null
  }

  writePendingTelegramPairings(
    input.userDataDir,
    pairings.filter((pairing) => pairing.code !== normalizedCode),
  )
  return match
}

const TelegramSpaceTokenSchema = Schema.Struct({
  botToken: nonEmptyTrimmedStringSchema,
  apiRoot: Schema.optional(Schema.NullOr(Schema.String)),
})

export function telegramSpaceToken(settings: unknown) {
  return Schema.decodeUnknownOption(TelegramSpaceTokenSchema)(
    settings || {},
  ).pipe(
    Option.map(({ botToken, apiRoot }) => {
      const root = apiRoot?.trim().replace(/\/+$/u, "") ?? ""
      return { botToken, apiRoot: root || TELEGRAM_DEFAULT_API_ROOT }
    }),
  )
}

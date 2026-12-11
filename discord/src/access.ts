import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"

export const DISCORD_DEFAULT_API_URL = "https://discord.com/api"

const DEFAULT_CHUNK_LIMIT = 1_800
const PAIRING_TTL_MS = 15 * 60 * 1000
const DISCORD_ACCESS_FILE_NAME = "discord-access.json"
const DISCORD_PENDING_PAIRINGS_FILE_NAME = "discord-pending-pairings.json"
const DISCORD_DOWNLOADS_DIR_NAME = "discord-downloads"

const nonEmptyTrimmedStringSchema = Schema.Trim.check(Schema.isMinLength(1))
const coercedPositiveIntegerSchema = Schema.Union([
  Schema.Number,
  Schema.NumberFromString,
]).check(Schema.isInt(), Schema.isGreaterThan(0))

const linkedAccountIdsSchema = Schema.Array(nonEmptyTrimmedStringSchema).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
)

const discordLinkedSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
})

type DiscordLinkedSettings = Schema.Schema.Type<
  typeof discordLinkedSettingsSchema
>

export function parseDiscordLinkedSettings(
  input: unknown,
): DiscordLinkedSettings {
  return Schema.decodeUnknownSync(discordLinkedSettingsSchema)(input || {})
}

const discordAccessSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
  ackReaction: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  chunkLimit: coercedPositiveIntegerSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHUNK_LIMIT)),
  ),
})

export const discordUserSettingsSchema = Schema.Struct({
  botToken: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  apiUrl: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed(DISCORD_DEFAULT_API_URL)),
  ),
  ...discordAccessSettingsSchema.fields,
})

const discordAccessStateSchema = Schema.Struct({
  pairedDmUserIds: Schema.Array(Schema.String),
  ackReaction: Schema.optional(Schema.String),
  chunkLimit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
})

type DiscordAccessState = Schema.Schema.Type<typeof discordAccessStateSchema>

const pendingPairingSchema = Schema.Struct({
  code: Schema.String,
  userId: Schema.String,
  username: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
})

type PendingDiscordPairing = Schema.Schema.Type<typeof pendingPairingSchema>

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

export function getDiscordPluginFiles(userDataDir: string) {
  return {
    accessFilePath: path.join(userDataDir, DISCORD_ACCESS_FILE_NAME),
    pairingsFilePath: path.join(
      userDataDir,
      DISCORD_PENDING_PAIRINGS_FILE_NAME,
    ),
    downloadsDir: path.join(userDataDir, DISCORD_DOWNLOADS_DIR_NAME),
  }
}

function buildDiscordAccessState(input: {
  userSettings: unknown
}): DiscordAccessState {
  const userSettings = Schema.decodeUnknownSync(discordAccessSettingsSchema)(
    input.userSettings || {},
  )
  const accessState: DiscordAccessState = {
    pairedDmUserIds: Array.from(
      new Set([...userSettings.allowFrom, ...userSettings.ownUserIds]),
    ).sort(),
    chunkLimit: userSettings.chunkLimit,
  }
  return userSettings.ackReaction
    ? { ...accessState, ackReaction: userSettings.ackReaction }
    : accessState
}

export function writeDiscordAccessState(input: {
  userDataDir: string
  userSettings: unknown
}): DiscordAccessState {
  const files = getDiscordPluginFiles(input.userDataDir)
  ensureDirectory(files.downloadsDir)
  const accessState = buildDiscordAccessState({
    userSettings: input.userSettings,
  })
  writeJsonFile(files.accessFilePath, accessState)
  return accessState
}

export function readDiscordAccessState(filePath: string): DiscordAccessState {
  return readJsonFile(filePath, discordAccessStateSchema, {
    pairedDmUserIds: [],
    chunkLimit: DEFAULT_CHUNK_LIMIT,
  })
}

export function readPendingDiscordPairings(
  userDataDir: string,
): PendingDiscordPairing[] {
  const { pairingsFilePath } = getDiscordPluginFiles(userDataDir)
  const parsed = readJsonFile(pairingsFilePath, pendingPairingsFileSchema, {
    pairings: [],
  })
  const now = Date.now()
  return (parsed.pairings ?? []).filter((pairing) => {
    const expiresAt = Date.parse(pairing.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > now
  })
}

function writePendingDiscordPairings(
  userDataDir: string,
  pairings: PendingDiscordPairing[],
): void {
  const { pairingsFilePath } = getDiscordPluginFiles(userDataDir)
  writeJsonFile(pairingsFilePath, {
    pairings,
  })
}

function createPairingCode(): string {
  return randomBytes(3).toString("hex").toUpperCase()
}

export function upsertPendingDiscordPairing(input: {
  userDataDir: string
  userId: string
  username: string
  now?: Date
}): PendingDiscordPairing {
  const now = input.now || new Date()
  const pairings = readPendingDiscordPairings(input.userDataDir).filter(
    (pairing) => pairing.userId !== input.userId,
  )
  const nextPairing: PendingDiscordPairing = {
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
  writePendingDiscordPairings(input.userDataDir, bounded)
  return nextPairing
}

export function consumePendingDiscordPairing(input: {
  userDataDir: string
  pairCode: string
}): PendingDiscordPairing | null {
  const normalizedCode = input.pairCode.trim().toUpperCase()
  if (!normalizedCode) {
    return null
  }

  const pairings = readPendingDiscordPairings(input.userDataDir)
  const match =
    pairings.find((pairing) => pairing.code === normalizedCode) || null
  if (!match) {
    return null
  }

  writePendingDiscordPairings(
    input.userDataDir,
    pairings.filter((pairing) => pairing.code !== normalizedCode),
  )
  return match
}

const DiscordSpaceTokenSchema = Schema.Struct({
  botToken: Schema.Trim.check(Schema.isMinLength(1)),
  apiUrl: Schema.optional(Schema.NullOr(Schema.String)),
})

export function discordSpaceToken(settings: unknown) {
  return Option.map(
    Schema.decodeUnknownOption(DiscordSpaceTokenSchema)(settings || {}),
    ({ botToken, apiUrl }) => {
      const normalized = apiUrl?.trim().replace(/\/+$/u, "") ?? ""
      return {
        botToken,
        apiUrl: normalized || DISCORD_DEFAULT_API_URL,
      }
    },
  )
}

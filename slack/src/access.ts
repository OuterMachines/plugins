import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"

const DEFAULT_CHUNK_LIMIT = 3_900
const PAIRING_TTL_MS = 15 * 60 * 1000
const SLACK_ACCESS_FILE_NAME = "slack-access.json"
const SLACK_PENDING_PAIRINGS_FILE_NAME = "slack-pending-pairings.json"
const SLACK_DOWNLOADS_DIR_NAME = "slack-downloads"

const nonEmptyTrimmedStringSchema = Schema.Trim.check(Schema.isMinLength(1))
const coercedPositiveIntegerSchema = Schema.Union([
  Schema.Number,
  Schema.NumberFromString,
]).check(Schema.isInt(), Schema.isGreaterThan(0))

export const SLACK_DEFAULT_API_URL = "https://slack.com/api/"
const DEFAULT_ACK_REACTION = "eyes"

const linkedAccountIdsSchema = Schema.Array(nonEmptyTrimmedStringSchema).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
)

const slackLinkedSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
})

type SlackLinkedSettings = Schema.Schema.Type<typeof slackLinkedSettingsSchema>

export function parseSlackLinkedSettings(input: unknown): SlackLinkedSettings {
  return Schema.decodeUnknownSync(slackLinkedSettingsSchema)(input || {})
}

export const slackUserSettingsSchema = Schema.Struct({
  botToken: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  appToken: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  clientId: Schema.Trim.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  clientSecret: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  apiUrl: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed(SLACK_DEFAULT_API_URL)),
  ),
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
  ackReaction: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ACK_REACTION)),
  ),
  chunkLimit: coercedPositiveIntegerSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHUNK_LIMIT)),
  ),
})

const slackAccessStateSchema = Schema.Struct({
  pairedDmUserIds: Schema.Array(Schema.String),
  ackReaction: Schema.optional(Schema.String),
  chunkLimit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
})

type SlackAccessState = Schema.Schema.Type<typeof slackAccessStateSchema>

const pendingPairingSchema = Schema.Struct({
  code: Schema.String,
  userId: Schema.String,
  username: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
})

type PendingSlackPairing = Schema.Schema.Type<typeof pendingPairingSchema>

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

export function getSlackPluginFiles(userDataDir: string) {
  return {
    accessFilePath: path.join(userDataDir, SLACK_ACCESS_FILE_NAME),
    pairingsFilePath: path.join(userDataDir, SLACK_PENDING_PAIRINGS_FILE_NAME),
    downloadsDir: path.join(userDataDir, SLACK_DOWNLOADS_DIR_NAME),
  }
}

const slackAccessSettingsSchema = Schema.Struct({
  allowFrom: linkedAccountIdsSchema,
  ownUserIds: linkedAccountIdsSchema,
  ackReaction: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ACK_REACTION)),
  ),
  chunkLimit: coercedPositiveIntegerSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHUNK_LIMIT)),
  ),
})

function buildSlackAccessState(input: {
  userSettings: unknown
}): SlackAccessState {
  const userSettings = Schema.decodeUnknownSync(slackAccessSettingsSchema)(
    input.userSettings || {},
  )
  const accessState: SlackAccessState = {
    pairedDmUserIds: Array.from(
      new Set([...userSettings.allowFrom, ...userSettings.ownUserIds]),
    ).sort(),
    chunkLimit: userSettings.chunkLimit,
  }
  return userSettings.ackReaction
    ? { ...accessState, ackReaction: userSettings.ackReaction }
    : accessState
}

export function writeSlackAccessState(input: {
  userDataDir: string
  userSettings: unknown
}): SlackAccessState {
  const files = getSlackPluginFiles(input.userDataDir)
  ensureDirectory(files.downloadsDir)
  const accessState = buildSlackAccessState({
    userSettings: input.userSettings,
  })
  writeJsonFile(files.accessFilePath, accessState)
  return accessState
}

export function readSlackAccessState(filePath: string): SlackAccessState {
  return readJsonFile(filePath, slackAccessStateSchema, {
    pairedDmUserIds: [],
    chunkLimit: DEFAULT_CHUNK_LIMIT,
  })
}

export function readPendingSlackPairings(
  userDataDir: string,
): PendingSlackPairing[] {
  const { pairingsFilePath } = getSlackPluginFiles(userDataDir)
  const parsed = readJsonFile(pairingsFilePath, pendingPairingsFileSchema, {
    pairings: [],
  })
  const now = Date.now()
  return (parsed.pairings ?? []).filter((pairing) => {
    const expiresAt = Date.parse(pairing.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > now
  })
}

function writePendingSlackPairings(
  userDataDir: string,
  pairings: PendingSlackPairing[],
): void {
  const { pairingsFilePath } = getSlackPluginFiles(userDataDir)
  writeJsonFile(pairingsFilePath, {
    pairings,
  })
}

function createPairingCode(): string {
  return randomBytes(3).toString("hex").toUpperCase()
}

export function upsertPendingSlackPairing(input: {
  userDataDir: string
  userId: string
  username: string
  now?: Date
}): PendingSlackPairing {
  const now = input.now || new Date()
  const pairings = readPendingSlackPairings(input.userDataDir).filter(
    (pairing) => pairing.userId !== input.userId,
  )
  const nextPairing: PendingSlackPairing = {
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
  writePendingSlackPairings(input.userDataDir, bounded)
  return nextPairing
}

export function consumePendingSlackPairing(input: {
  userDataDir: string
  pairCode: string
}): PendingSlackPairing | null {
  const normalizedCode = input.pairCode.trim().toUpperCase()
  if (!normalizedCode) {
    return null
  }

  const pairings = readPendingSlackPairings(input.userDataDir)
  const match =
    pairings.find((pairing) => pairing.code === normalizedCode) || null
  if (!match) {
    return null
  }

  writePendingSlackPairings(
    input.userDataDir,
    pairings.filter((pairing) => pairing.code !== normalizedCode),
  )
  return match
}

const SlackSpaceTokensSchema = Schema.Struct({
  botToken: Schema.Trim.check(Schema.isMinLength(1)),
  appToken: Schema.Trim.check(Schema.isMinLength(1)),
  apiUrl: Schema.Trim.pipe(
    Schema.withDecodingDefault(Effect.succeed(SLACK_DEFAULT_API_URL)),
  ),
})

export function slackSpaceTokens(settings: unknown) {
  return Option.map(
    Schema.decodeUnknownOption(SlackSpaceTokensSchema)(settings || {}),
    (tokens) => ({
      ...tokens,
      apiUrl: tokens.apiUrl || SLACK_DEFAULT_API_URL,
    }),
  )
}

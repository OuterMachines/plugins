import fs from "node:fs"
import path from "node:path"

import { Effect, Context as EffectContext, Layer, Schema } from "effect"

export const TelegramBotConfigSchema = Schema.Struct({
  spaceId: Schema.String,
  spaceSlug: Schema.String,
  spaceName: Schema.String,
  botToken: Schema.String,
  apiRoot: Schema.optional(Schema.String),
})
export type TelegramBotConfig = Schema.Schema.Type<
  typeof TelegramBotConfigSchema
>

const decodeBots = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(TelegramBotConfigSchema)),
)

export interface TelegramServerConfigApi {
  readonly bots: ReadonlyArray<TelegramBotConfig>
  readonly accessFilePath: string
  readonly pairingsFilePath: string
  readonly pairingsUserDataDir: string
  readonly downloadDir: string
}

class MissingTelegramServerConfigError extends Error {
  readonly missingKeys: string[]

  constructor(missingKeys: string[]) {
    super(
      `Telegram app socket skipped startup because setup is incomplete. Missing: ${missingKeys.join(", ")}.`,
    )
    this.name = "MissingTelegramServerConfigError"
    this.missingKeys = missingKeys
  }
}

export function isMissingTelegramServerConfigError(
  error: unknown,
): error is MissingTelegramServerConfigError {
  return error instanceof MissingTelegramServerConfigError
}

function readTelegramServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): TelegramServerConfigApi {
  const bots = decodeBots(env.OUTER_TELEGRAM_BOTS || "[]").filter(
    (bot) => bot.botToken.trim().length > 0,
  )
  const accessFilePath = env.OUTER_TELEGRAM_ACCESS_FILE || ""
  const pairingsFilePath = env.OUTER_TELEGRAM_PAIRINGS_FILE || ""
  const downloadDir =
    env.OUTER_TELEGRAM_DOWNLOAD_DIR || path.join(process.cwd(), "downloads")

  const missingKeys = [
    bots.length > 0 ? "" : "OUTER_TELEGRAM_BOTS",
    accessFilePath ? "" : "OUTER_TELEGRAM_ACCESS_FILE",
    pairingsFilePath ? "" : "OUTER_TELEGRAM_PAIRINGS_FILE",
  ].filter(Boolean)
  if (missingKeys.length > 0) {
    throw new MissingTelegramServerConfigError(missingKeys)
  }

  fs.mkdirSync(downloadDir, { recursive: true })

  return {
    bots,
    accessFilePath,
    pairingsFilePath,
    pairingsUserDataDir: path.dirname(pairingsFilePath),
    downloadDir,
  }
}

export class TelegramServerConfig extends EffectContext.Service<
  TelegramServerConfig,
  TelegramServerConfigApi
>()("@outer/plugin-telegram/TelegramServerConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => TelegramServerConfig.of(readTelegramServerConfig())),
  )
}

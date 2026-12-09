import fs from "node:fs"
import path from "node:path"

import { Effect, Context as EffectContext, Layer, Schema } from "effect"
import { DISCORD_DEFAULT_API_URL } from "#discord/access"

const DEFAULT_HANDLED_MESSAGE_TTL_MS = 5 * 60 * 1000

export const DiscordBotConfigSchema = Schema.Struct({
  spaceId: Schema.String,
  spaceSlug: Schema.String,
  spaceName: Schema.String,
  botToken: Schema.String,
  apiUrl: Schema.optional(Schema.String),
})
export type DiscordBotConfig = Schema.Schema.Type<typeof DiscordBotConfigSchema>

const decodeBots = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(DiscordBotConfigSchema)),
)

interface DiscordServerConfigApi {
  readonly bots: ReadonlyArray<DiscordBotConfig>
  readonly accessFilePath: string
  readonly pairingsFilePath: string
  readonly pairingsUserDataDir: string
  readonly downloadDir: string
  readonly handledMessageTtlMs: number
}

export class DiscordServerConfig extends EffectContext.Service<
  DiscordServerConfig,
  DiscordServerConfigApi
>()("@outer/plugin-discord/DiscordServerConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => {
      const bots = decodeBots(process.env.OUTER_DISCORD_BOTS || "[]").map(
        (bot) => ({
          ...bot,
          apiUrl:
            bot.apiUrl?.trim().replace(/\/+$/u, "") || DISCORD_DEFAULT_API_URL,
        }),
      )
      const accessFilePath = process.env.OUTER_DISCORD_ACCESS_FILE || ""
      const pairingsFilePath = process.env.OUTER_DISCORD_PAIRINGS_FILE || ""
      const downloadDir =
        process.env.OUTER_DISCORD_DOWNLOAD_DIR ||
        path.join(process.cwd(), "downloads")

      if (bots.length === 0 || !accessFilePath || !pairingsFilePath) {
        throw new Error(
          "Discord app socket requires OUTER_DISCORD_BOTS with at least one Space's bot token, OUTER_DISCORD_ACCESS_FILE, and OUTER_DISCORD_PAIRINGS_FILE",
        )
      }

      fs.mkdirSync(downloadDir, { recursive: true })

      return DiscordServerConfig.of({
        bots,
        accessFilePath,
        pairingsFilePath,
        pairingsUserDataDir: path.dirname(pairingsFilePath),
        downloadDir,
        handledMessageTtlMs: DEFAULT_HANDLED_MESSAGE_TTL_MS,
      })
    }),
  )
}

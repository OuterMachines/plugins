import fs from "node:fs"
import path from "node:path"

import { Effect, Context as EffectContext, Layer, Schema } from "effect"
import { SLACK_DEFAULT_API_URL } from "#slack/access"

const DEFAULT_HANDLED_MESSAGE_TTL_MS = 5 * 60 * 1000

export const SlackBotConfigSchema = Schema.Struct({
  spaceId: Schema.String,
  spaceSlug: Schema.String,
  spaceName: Schema.String,
  botToken: Schema.String,
  appToken: Schema.String,
  apiUrl: Schema.String,
})
export type SlackBotConfig = Schema.Schema.Type<typeof SlackBotConfigSchema>

const decodeBots = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(SlackBotConfigSchema)),
)

interface SlackServerConfigApi {
  readonly bots: ReadonlyArray<SlackBotConfig>
  readonly accessFilePath: string
  readonly pairingsFilePath: string
  readonly pairingsUserDataDir: string
  readonly downloadDir: string
  readonly handledMessageTtlMs: number
}

function withTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`
}

export class SlackServerConfig extends EffectContext.Service<
  SlackServerConfig,
  SlackServerConfigApi
>()("@outer/plugin-slack/SlackServerConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => {
      const bots = decodeBots(process.env.OUTER_SLACK_BOTS || "[]").map(
        (bot) => ({
          ...bot,
          apiUrl: withTrailingSlash(bot.apiUrl.trim() || SLACK_DEFAULT_API_URL),
        }),
      )
      const accessFilePath = process.env.OUTER_SLACK_ACCESS_FILE || ""
      const pairingsFilePath = process.env.OUTER_SLACK_PAIRINGS_FILE || ""
      const downloadDir =
        process.env.OUTER_SLACK_DOWNLOAD_DIR ||
        path.join(process.cwd(), "downloads")

      if (bots.length === 0 || !accessFilePath || !pairingsFilePath) {
        throw new Error(
          "Slack app socket requires OUTER_SLACK_BOTS with at least one Space's tokens, OUTER_SLACK_ACCESS_FILE, and OUTER_SLACK_PAIRINGS_FILE",
        )
      }

      fs.mkdirSync(downloadDir, { recursive: true })

      return SlackServerConfig.of({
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

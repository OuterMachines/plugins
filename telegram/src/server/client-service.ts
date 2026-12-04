import { Effect, Context as EffectContext, Layer, Predicate } from "effect"

import { Bot } from "grammy"

import { TELEGRAM_DEFAULT_API_ROOT } from "#telegram/access"
import type { TelegramBotLike } from "#telegram/server/bot-types"
import {
  type TelegramBotConfig,
  TelegramServerConfig,
} from "#telegram/server/config"

export interface TelegramPollingGate {
  open: boolean
  stillHere: () => boolean
}

export interface TelegramBot {
  readonly spaceId: string
  readonly spaceSlug: string
  readonly spaceName: string
  readonly botToken: string
  readonly apiRoot: string
  readonly botId: string
  readonly username: string
  readonly bot: TelegramBotLike
  readonly pollingGate: TelegramPollingGate
}

interface TelegramClientServiceApi {
  readonly bots: ReadonlyArray<TelegramBot>
}

function telegramBot(bot: TelegramBotLike) {
  return bot
}

function makeTelegramBot(config: TelegramBotConfig) {
  return Effect.gen(function* () {
    const apiRoot = config.apiRoot?.trim() || TELEGRAM_DEFAULT_API_ROOT
    const bot = new Bot(
      config.botToken,
      config.apiRoot?.trim() ? { client: { apiRoot } } : undefined,
    )
    const pollingGate: TelegramPollingGate = {
      open: false,
      stillHere: () => false,
    }
    bot.api.config.use((previous, method, payload, signal) =>
      method === "getUpdates" && (!pollingGate.open || !pollingGate.stillHere())
        ? Promise.reject(
            new Error(
              "This computer is not receiving for the bot now, so it does not ask Telegram for updates.",
            ),
          )
        : previous(method, payload, signal),
    )
    const me = yield* Effect.tryPromise({
      try: () => bot.api.getMe(),
      catch: (cause) =>
        Predicate.isError(cause) ? cause : new Error(String(cause)),
    })
    bot.botInfo = me
    const made: TelegramBot = {
      spaceId: config.spaceId,
      spaceSlug: config.spaceSlug,
      spaceName: config.spaceName,
      botToken: config.botToken,
      apiRoot,
      botId: String(me.id),
      username: me.username,
      bot: telegramBot(bot),
      pollingGate,
    }
    return made
  })
}

export class TelegramClientService extends EffectContext.Service<
  TelegramClientService,
  TelegramClientServiceApi
>()("@outer/plugin-telegram/TelegramClientService") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* TelegramServerConfig
      const bots: Array<TelegramBot> = []
      for (const botConfig of config.bots) {
        const made = yield* makeTelegramBot(botConfig).pipe(Effect.result)
        if (made._tag === "Success") {
          const holder = bots.find((bot) => bot.botId === made.success.botId)
          if (holder === undefined) bots.push(made.success)
          else
            process.stderr.write(
              `Telegram bot for Space ${botConfig.spaceSlug} did not start: Space ${holder.spaceSlug} already uses the same bot\n`,
            )
        } else
          process.stderr.write(
            `Telegram bot for Space ${botConfig.spaceSlug} did not start: ${made.failure.message}\n`,
          )
      }
      return TelegramClientService.of({ bots })
    }),
  )
}

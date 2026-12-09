import {
  createManagedChannelAppSocketService,
  type ManagedOuterAppFactory,
  type ManagedChannelInboundLimits,
  type ManagedChannelAppSocketServiceApi,
  type ManagedChannelAppSocketSubmitResult,
} from "@outer/plugin-helpers/channels/app-socket"
import { Effect, Context as EffectContext, Layer } from "effect"

export type TelegramAppSocketServiceApi =
  ManagedChannelAppSocketServiceApi<ManagedChannelAppSocketSubmitResult>

function createTelegramAppSocketService(
  makeApp?: ManagedOuterAppFactory,
  inboundLimits?: ManagedChannelInboundLimits,
): TelegramAppSocketServiceApi {
  return createManagedChannelAppSocketService<ManagedChannelAppSocketSubmitResult>(
    {
      makeApp,
      inboundLimits,
      appId: "com.outer.telegram",
      appName: "Telegram",
      retryLogLabel: "Telegram",
      mapSubmitResult: (result) => result,
      channel: {
        channelId: "telegram",
        displayName: "Telegram",
        jidPrefixes: ["tg:"],
        capabilities: [
          "send",
          "typing",
          "attachments",
          "interactions",
          "draft_stream",
        ],
      },
    },
  )
}

export class TelegramAppSocketService extends EffectContext.Service<
  TelegramAppSocketService,
  TelegramAppSocketServiceApi
>()("@outer/plugin-telegram/TelegramAppSocketService") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.sync(() => createTelegramAppSocketService()),
      (service) => service.close(),
    ).pipe(Effect.map((service) => TelegramAppSocketService.of(service))),
  )
}

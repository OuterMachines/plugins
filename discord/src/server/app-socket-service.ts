import {
  createManagedChannelAppSocketService,
  type ManagedOuterAppFactory,
  type ManagedChannelInboundLimits,
  type ManagedChannelAppSocketServiceApi,
  type ManagedChannelAppSocketSubmitResult,
} from "@outer/plugin-helpers/channels/app-socket"
import { Effect, Context as EffectContext, Layer } from "effect"

export type DiscordAppSocketServiceApi =
  ManagedChannelAppSocketServiceApi<ManagedChannelAppSocketSubmitResult>

function createDiscordAppSocketService(
  makeApp?: ManagedOuterAppFactory,
  inboundLimits?: ManagedChannelInboundLimits,
): DiscordAppSocketServiceApi {
  return createManagedChannelAppSocketService<ManagedChannelAppSocketSubmitResult>(
    {
      makeApp,
      inboundLimits,
      appId: "com.outer.discord",
      appName: "Discord",
      retryLogLabel: "Discord",
      mapSubmitResult: (result) => result,
      channel: {
        channelId: "discord",
        displayName: "Discord",
        jidPrefixes: ["dc:"],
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

export class DiscordAppSocketService extends EffectContext.Service<
  DiscordAppSocketService,
  DiscordAppSocketServiceApi
>()("@outer/plugin-discord/DiscordAppSocketService") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.sync(() => createDiscordAppSocketService()),
      (service) => service.close(),
    ).pipe(Effect.map((service) => DiscordAppSocketService.of(service))),
  )
}

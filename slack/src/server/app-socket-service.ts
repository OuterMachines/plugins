import {
  createManagedChannelAppSocketService,
  type ManagedOuterAppFactory,
  type ManagedChannelInboundLimits,
  type ManagedChannelAppSocketServiceApi,
  type ManagedChannelAppSocketSubmitResult,
} from "@outer/plugin-helpers/channels/app-socket"
import { Effect, Context as EffectContext, Layer } from "effect"

export type SlackAppSocketServiceApi =
  ManagedChannelAppSocketServiceApi<ManagedChannelAppSocketSubmitResult>

function createSlackAppSocketService(
  makeApp?: ManagedOuterAppFactory,
  inboundLimits?: ManagedChannelInboundLimits,
): SlackAppSocketServiceApi {
  return createManagedChannelAppSocketService<ManagedChannelAppSocketSubmitResult>(
    {
      makeApp,
      inboundLimits,
      appId: "com.outer.slack",
      appName: "Slack",
      retryLogLabel: "Slack",
      mapSubmitResult: (result) => result,
      channel: {
        channelId: "slack",
        displayName: "Slack",
        jidPrefixes: ["sl:"],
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

export class SlackAppSocketService extends EffectContext.Service<
  SlackAppSocketService,
  SlackAppSocketServiceApi
>()("@outer/plugin-slack/SlackAppSocketService") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.sync(() => createSlackAppSocketService()),
      (service) => service.close(),
    ).pipe(Effect.map((service) => SlackAppSocketService.of(service))),
  )
}

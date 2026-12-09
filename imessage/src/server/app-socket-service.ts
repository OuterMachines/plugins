import {
  createManagedChannelAppSocketService,
  type ManagedOuterAppFactory,
  type ManagedChannelInboundLimits,
  type ManagedChannelAppSocketServiceApi,
} from "@outer/plugin-helpers/channels/app-socket"
import { Effect, Context as EffectContext, Layer } from "effect"

export type IMessageAppSocketServiceApi =
  ManagedChannelAppSocketServiceApi<void>

function createIMessageAppSocketService(
  makeApp?: ManagedOuterAppFactory,
  inboundLimits?: ManagedChannelInboundLimits,
): IMessageAppSocketServiceApi {
  return createManagedChannelAppSocketService<void>({
    makeApp,
    inboundLimits,
    appId: "com.outer.imessage",
    appName: "iMessage",
    retryLogLabel: "iMessage",
    mapSubmitResult: () => undefined,
    connectLogMessage: ({ appId, gateway, connectionId, credential }) =>
      `iMessage app socket connected. appId=${appId} gateway=${gateway || "default"} connectionId=${connectionId} credential=${credential}`,
    channel: {
      channelId: "imessage",
      displayName: "iMessage",
      jidPrefixes: ["imessage:"],
      capabilities: ["send", "attachments", "interactions"],
    },
  })
}

export class IMessageAppSocketService extends EffectContext.Service<
  IMessageAppSocketService,
  IMessageAppSocketServiceApi
>()("@outer/plugin-imessage/IMessageAppSocketService") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.sync(() => createIMessageAppSocketService()),
      (service) => service.close(),
    ).pipe(Effect.map((service) => IMessageAppSocketService.of(service))),
  )
}

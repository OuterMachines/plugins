import {
  createManagedChannelAppSocketService,
  DEFAULT_MANAGED_CHANNEL_INBOUND_LIMITS,
  type ManagedChannelAppSocketServiceApi,
  type ManagedChannelAppSocketSubmitResult,
} from "@outer/plugin-helpers/channels/app-socket"
import { Effect, Context as EffectContext, Layer } from "effect"

const CAUGHT_UP_TEXTS_MS = 24 * 60 * 60 * 1000

export type LinqAppSocketServiceApi =
  ManagedChannelAppSocketServiceApi<ManagedChannelAppSocketSubmitResult>

export class LinqAppSocketService extends EffectContext.Service<
  LinqAppSocketService,
  LinqAppSocketServiceApi
>()("@outer/plugin-linq/LinqAppSocketService") {
  static readonly layer = Layer.effect(
    this,
    Effect.acquireRelease(
      Effect.sync(() =>
        createManagedChannelAppSocketService<ManagedChannelAppSocketSubmitResult>(
          {
            appId: "com.outer.linq",
            appName: "Linq",
            retryLogLabel: "Linq",
            mapSubmitResult: (result) => result,
            inboundLimits: {
              ...DEFAULT_MANAGED_CHANNEL_INBOUND_LIMITS,
              backlogMs: CAUGHT_UP_TEXTS_MS,
            },
            channel: {
              channelId: "linq",
              displayName: "Linq",
              jidPrefixes: ["lq:"],
              capabilities: ["send", "typing", "interactions"],
            },
          },
        ),
      ),
      (service) => service.close(),
    ).pipe(Effect.map((service) => LinqAppSocketService.of(service))),
  )
}

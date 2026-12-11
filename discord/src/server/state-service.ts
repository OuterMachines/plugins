import {
  Effect,
  Context as EffectContext,
  Layer,
  Ref,
  Schema,
  Semaphore,
  SynchronizedRef,
} from "effect"

import { DiscordServerConfig } from "./config.js"

interface DiscordPermissionMessageRef {
  readonly channelId: string
  readonly messageId: string
}

const DiscordDraftPreviewRefSchema = Schema.Struct({
  runId: Schema.String,
  draftId: Schema.String,
  chatJid: Schema.String,
  channelId: Schema.String,
  messageId: Schema.String,
  lastText: Schema.String,
})
type DiscordDraftPreviewRef = Schema.Schema.Type<
  typeof DiscordDraftPreviewRefSchema
>

interface DiscordServerStateApi {
  readonly runForMessageId: <A, E, R>(
    messageId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | undefined, E, R>
  readonly runForDraftRunId: <A, E, R>(
    runId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>
  readonly rememberPermissionTargetChannelId: (
    requestId: string,
    channelId: string,
  ) => Effect.Effect<void>
  readonly getPermissionTargetChannelId: (
    requestId: string,
  ) => Effect.Effect<string | undefined>
  readonly rememberPermissionMessages: (
    requestId: string,
    refs: ReadonlyArray<DiscordPermissionMessageRef>,
  ) => Effect.Effect<void>
  readonly takePermissionMessages: (
    requestId: string,
  ) => Effect.Effect<DiscordPermissionMessageRef[]>
  readonly clearPermissionRequest: (requestId: string) => Effect.Effect<void>
  readonly rememberDraftPreview: (
    preview: DiscordDraftPreviewRef,
  ) => Effect.Effect<void>
  readonly getDraftPreview: (
    runId: string,
  ) => Effect.Effect<DiscordDraftPreviewRef | undefined>
  readonly takeDraftPreview: (
    runId: string,
  ) => Effect.Effect<DiscordDraftPreviewRef | undefined>
  readonly forgetDraftPreview: (runId: string) => Effect.Effect<void>
}

export class DiscordServerState extends EffectContext.Service<
  DiscordServerState,
  DiscordServerStateApi
>()("@outer/plugin-discord/DiscordServerState") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* DiscordServerConfig
      const handledMessageIds = yield* Ref.make(new Map<string, number>())
      const permissionTargetChannelIds = yield* Ref.make(
        new Map<string, string>(),
      )
      const permissionMessageRefs = yield* Ref.make(
        new Map<string, DiscordPermissionMessageRef[]>(),
      )
      const draftPreviewRefs = yield* Ref.make(
        new Map<string, DiscordDraftPreviewRef>(),
      )
      const draftRunSemaphores = yield* SynchronizedRef.make(
        new Map<string, Semaphore.Semaphore>(),
      )

      const cleanupHandledMessageIds = (
        entries: Map<string, number>,
        now = Date.now(),
      ): void => {
        for (const [messageId, expiresAt] of entries.entries()) {
          if (expiresAt <= now) {
            entries.delete(messageId)
          }
        }
      }

      const claimMessageId = (messageId: string) =>
        Ref.modify(handledMessageIds, (entries) => {
          const now = Date.now()
          cleanupHandledMessageIds(entries, now)
          if (entries.has(messageId)) {
            return [false, entries] as const
          }
          entries.set(messageId, now + config.handledMessageTtlMs)
          return [true, entries] as const
        })

      const releaseMessageId = (messageId: string) =>
        Ref.update(handledMessageIds, (entries) => {
          entries.delete(messageId)
          return entries
        })

      const draftRunSemaphore = (runId: string) =>
        SynchronizedRef.modifyEffect(draftRunSemaphores, (entries) => {
          const existing = entries.get(runId)
          if (existing) {
            return Effect.succeed([existing, entries] as const)
          }

          return Semaphore.make(1).pipe(
            Effect.map((semaphore) => {
              const next = new Map(entries)
              next.set(runId, semaphore)
              while (next.size > 256) {
                const oldest = next.keys().next().value
                if (oldest === undefined) break
                next.delete(oldest)
              }
              return [semaphore, next] as const
            }),
          )
        })

      return DiscordServerState.of({
        runForMessageId: (messageId, effect) =>
          Effect.gen(function* () {
            const claimed = yield* claimMessageId(messageId)
            if (!claimed) {
              return undefined
            }

            return yield* effect.pipe(
              Effect.tapError(() => releaseMessageId(messageId)),
            )
          }),
        runForDraftRunId: (runId, effect) =>
          Effect.gen(function* () {
            const semaphore = yield* draftRunSemaphore(runId)
            return yield* Semaphore.withPermit(semaphore, effect)
          }),
        rememberPermissionTargetChannelId: (requestId, channelId) =>
          Ref.update(permissionTargetChannelIds, (entries) => {
            entries.set(requestId, channelId)
            return entries
          }),
        getPermissionTargetChannelId: (requestId) =>
          Ref.get(permissionTargetChannelIds).pipe(
            Effect.map((entries) => entries.get(requestId)),
          ),
        rememberPermissionMessages: (requestId, refs) =>
          Ref.update(permissionMessageRefs, (entries) => {
            entries.set(requestId, [...refs])
            return entries
          }),
        takePermissionMessages: (requestId) =>
          Ref.modify(permissionMessageRefs, (entries) => {
            const refs = entries.get(requestId) || []
            entries.delete(requestId)
            return [refs, entries] as const
          }).pipe(
            Effect.tap(() =>
              Ref.update(permissionTargetChannelIds, (entries) => {
                entries.delete(requestId)
                return entries
              }),
            ),
          ),
        clearPermissionRequest: (requestId) =>
          Effect.all(
            [
              Ref.update(permissionMessageRefs, (entries) => {
                entries.delete(requestId)
                return entries
              }),
              Ref.update(permissionTargetChannelIds, (entries) => {
                entries.delete(requestId)
                return entries
              }),
            ],
            { discard: true },
          ),
        rememberDraftPreview: (preview) =>
          Ref.update(draftPreviewRefs, (entries) => {
            entries.set(preview.runId, preview)
            return entries
          }),
        getDraftPreview: (runId) =>
          Ref.get(draftPreviewRefs).pipe(
            Effect.map((entries) => entries.get(runId)),
          ),
        takeDraftPreview: (runId) =>
          Ref.modify(draftPreviewRefs, (entries) => {
            const preview = entries.get(runId)
            entries.delete(runId)
            return [preview, entries] as const
          }),
        forgetDraftPreview: (runId) =>
          Ref.update(draftPreviewRefs, (entries) => {
            entries.delete(runId)
            return entries
          }),
      })
    }),
  )
}

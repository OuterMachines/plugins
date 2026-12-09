import { Effect, FileSystem, Option, Path, Schema, Semaphore } from "effect"

export const MANAGED_CHANNEL_SENT_OUTBOUND_ENV =
  "OUTER_CHANNEL_SENT_OUTBOUND_FILE"

const KEPT_SENT = 1_000

const SentOutboundSchema = Schema.Struct({
  id: Schema.String,
  platformMessageId: Schema.optional(Schema.String),
  sentAt: Schema.String,
})
type SentOutbound = Schema.Schema.Type<typeof SentOutboundSchema>

const SentOutboundFileSchema = Schema.fromJsonString(
  Schema.Struct({ sent: Schema.Array(SentOutboundSchema) }),
)
const decodeSentOutboundFile = Schema.decodeUnknownOption(
  SentOutboundFileSchema,
)
const encodeSentOutboundFile = Schema.encodeEffect(SentOutboundFileSchema)

export type ManagedChannelSentOutbound = {
  readonly platformMessageId?: string
}

export function managedChannelSentOutboundEnv(userDataDir: string) {
  return {
    [MANAGED_CHANNEL_SENT_OUTBOUND_ENV]: `${userDataDir}/channel-sent-outbound.json`,
  }
}

function deliveredOf(entry: SentOutbound): ManagedChannelSentOutbound {
  return entry.platformMessageId === undefined
    ? {}
    : { platformMessageId: entry.platformMessageId }
}

export function makeManagedChannelSentOutboundStore(file: string | undefined) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const kept = new Map<string, SentOutbound>()
    if (file !== undefined) {
      const stored = yield* fileSystem.readFileString(file).pipe(
        Effect.map(decodeSentOutboundFile),
        Effect.orElseSucceed(() => Option.none()),
      )
      if (Option.isSome(stored))
        for (const entry of stored.value.sent) kept.set(entry.id, entry)
    }
    const writing = yield* Semaphore.make(1)
    const save = (target: string) =>
      Effect.gen(function* () {
        const text = yield* encodeSentOutboundFile({ sent: [...kept.values()] })
        yield* fileSystem.makeDirectory(path.dirname(target), {
          recursive: true,
        })
        yield* fileSystem.writeFileString(`${target}.next`, text)
        yield* fileSystem.rename(`${target}.next`, target)
      }).pipe(writing.withPermits(1))

    return {
      sent: (id: string) =>
        Effect.sync(() =>
          Option.map(Option.fromNullishOr(kept.get(id)), deliveredOf),
        ),
      remember: (id: string, delivered: ManagedChannelSentOutbound) =>
        Effect.gen(function* () {
          kept.delete(id)
          kept.set(id, {
            id,
            ...delivered,
            sentAt: new Date().toISOString(),
          })
          for (const oldest of kept.keys()) {
            if (kept.size <= KEPT_SENT) break
            kept.delete(oldest)
          }
          if (file !== undefined) yield* save(file)
        }),
    }
  })
}

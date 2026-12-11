import { Cause, Effect, Option, Ref, Schema, Semaphore } from "effect"

export const CHANNEL_MESSAGE_TRIES = 5
export const CHANNEL_MESSAGE_RETRY_EVERY_MS = 60_000
const KEPT_HANDLED = 500
const KEPT_PENDING = 100

export type ChannelMessageTry = {
  readonly number: number
  readonly last: boolean
}

export type ChannelMessageOutcome =
  | { readonly kind: "taken" }
  | { readonly kind: "again"; readonly reason: string }

export const channelMessageTaken: ChannelMessageOutcome = { kind: "taken" }

export function channelMessageAgain(reason: string): ChannelMessageOutcome {
  return { kind: "again", reason }
}

export function channelFileUnfetched(placeholder: string, channel: string) {
  return `${placeholder} (${channel}'s file could not be fetched)`
}

export function channelMessageUntakenText(reason: string) {
  return `Outer could not take this message after ${CHANNEL_MESSAGE_TRIES} tries, so no agent has seen it. Please send it again. (${reason.slice(0, 300)})`
}

export interface ChannelMessageRetryStore {
  readonly load: Effect.Effect<string | null>
  readonly save: (text: string) => Effect.Effect<void>
}

export type ChannelMessageLogLevel = "info" | "warning" | "error"

export interface ChannelMessageRetry<Item> {
  readonly handle: (key: string, item: Item) => Effect.Effect<void>
  readonly retryPending: Effect.Effect<void>
  readonly handled: (key: string) => Effect.Effect<boolean>
}

export function makeChannelMessageRetry<Item, Encoded>(input: {
  readonly label: string
  readonly itemSchema: Schema.Codec<Item, Encoded>
  readonly store: ChannelMessageRetryStore
  readonly attempt: (
    item: Item,
    at: ChannelMessageTry,
  ) => Effect.Effect<ChannelMessageOutcome>
  readonly untaken: (item: Item, reason: string) => Effect.Effect<boolean>
  readonly log: (
    level: ChannelMessageLogLevel,
    text: string,
  ) => Effect.Effect<void>
}): Effect.Effect<ChannelMessageRetry<Item>> {
  return Effect.gen(function* () {
    const StateSchema = Schema.fromJsonString(
      Schema.Struct({
        handled: Schema.Array(Schema.String),
        pending: Schema.Array(
          Schema.Struct({
            key: Schema.String,
            tries: Schema.Int,
            reason: Schema.String,
            item: input.itemSchema,
          }),
        ),
      }),
    )
    type State = typeof StateSchema.Type
    const empty: State = { handled: [], pending: [] }
    const loaded = yield* input.store.load
    const state = yield* Ref.make(
      loaded === null
        ? empty
        : Option.getOrElse(
            Schema.decodeUnknownOption(StateSchema)(loaded),
            () => empty,
          ),
    )
    const permit = yield* Semaphore.make(1)
    const save = Ref.get(state).pipe(
      Effect.flatMap((held) => Schema.encodeEffect(StateSchema)(held)),
      Effect.flatMap(input.store.save),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : input.log(
              "warning",
              `${input.label}s waiting to be tried again could not be saved: ${String(Cause.squash(cause))}`,
            ),
      ),
    )
    const settle = (key: string) =>
      Ref.update(state, (held) => ({
        handled: [...held.handled.filter((seen) => seen !== key), key].slice(
          -KEPT_HANDLED,
        ),
        pending: held.pending.filter((waiting) => waiting.key !== key),
      })).pipe(Effect.andThen(save))

    const handleOnce = (key: string, item: Item) =>
      Effect.gen(function* () {
        const held = yield* Ref.get(state)
        if (held.handled.includes(key)) return
        const prior = held.pending.find((waiting) => waiting.key === key)
        const number = (prior?.tries ?? 0) + 1
        const last = number >= CHANNEL_MESSAGE_TRIES
        const outcome = yield* input
          .attempt(item, { number, last })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.succeed(
                    channelMessageAgain(String(Cause.squash(cause))),
                  ),
            ),
          )
        if (outcome.kind === "taken") {
          yield* settle(key)
          return
        }
        if (!last) {
          yield* Ref.update(state, (current) => ({
            handled: current.handled,
            pending: [
              ...current.pending.filter((waiting) => waiting.key !== key),
              { key, tries: number, reason: outcome.reason, item },
            ].slice(-KEPT_PENDING),
          }))
          yield* save
          yield* input.log(
            "warning",
            `${input.label} ${key} is tried again within a minute (try ${number} of ${CHANNEL_MESSAGE_TRIES}): ${outcome.reason}`,
          )
          return
        }
        const told = yield* input
          .untaken(item, outcome.reason)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : input
                    .log(
                      "error",
                      `${input.label} ${key} was not taken, and telling its sender failed too: ${String(Cause.squash(cause))}`,
                    )
                    .pipe(Effect.as(false)),
            ),
          )
        yield* settle(key)
        yield* input.log(
          "error",
          told
            ? `${input.label} ${key} was not taken after ${CHANNEL_MESSAGE_TRIES} tries, so its sender was told: ${outcome.reason}`
            : `${input.label} ${key} was not taken after ${CHANNEL_MESSAGE_TRIES} tries; it was not for Outer, so nobody was told: ${outcome.reason}`,
        )
      })

    return {
      handle: (key, item) => permit.withPermit(handleOnce(key, item)),
      retryPending: permit.withPermit(
        Effect.gen(function* () {
          const held = yield* Ref.get(state)
          for (const waiting of held.pending)
            yield* handleOnce(waiting.key, waiting.item)
        }),
      ),
      handled: (key) =>
        Ref.get(state).pipe(Effect.map((held) => held.handled.includes(key))),
    } satisfies ChannelMessageRetry<Item>
  })
}

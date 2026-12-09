import {
  Effect,
  Context as EffectContext,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect"
import { LinqServerConfig } from "#linq/server/config"
import { LinqPartSchema } from "#linq/server/linq-api"

const KEPT_HANDLED = 500
const KEPT_PENDING = 100

const PendingTextSchema = Schema.Struct({
  messageId: Schema.String,
  chatId: Schema.String,
  sender: Schema.String,
  parts: Schema.Array(LinqPartSchema),
  sentAt: Schema.String,
  tries: Schema.Int,
  spaces: Schema.Array(Schema.String),
  reason: Schema.String,
})
type PendingText = Schema.Schema.Type<typeof PendingTextSchema>

const SettledTextSchema = Schema.Struct({
  messageId: Schema.String,
  spaces: Schema.Array(Schema.String),
})

const LineStateSchema = Schema.Struct({
  lastSeenAt: Schema.NullOr(Schema.String),
  handled: Schema.Array(Schema.String),
  pending: Schema.optional(Schema.Array(PendingTextSchema)),
  settled: Schema.optional(Schema.Array(SettledTextSchema)),
})
type LineState = Schema.Schema.Type<typeof LineStateSchema>

const emptyState: LineState = { lastSeenAt: null, handled: [] }

interface LinqServerStateApi {
  readonly lastSeenAt: (accountId: string) => Effect.Effect<string | null>
  readonly handled: (
    accountId: string,
    messageId: string,
  ) => Effect.Effect<boolean>
  readonly markHandled: (
    accountId: string,
    messageId: string,
  ) => Effect.Effect<void>
  readonly settledFor: (
    accountId: string,
    messageId: string,
  ) => Effect.Effect<ReadonlyArray<string> | undefined>
  readonly settle: (
    accountId: string,
    messageId: string,
    spaces: ReadonlyArray<string>,
  ) => Effect.Effect<void>
  readonly seen: (accountId: string, at: string) => Effect.Effect<void>
  readonly pending: (
    accountId: string,
  ) => Effect.Effect<ReadonlyArray<PendingText>>
  readonly keepPending: (
    accountId: string,
    text: PendingText,
  ) => Effect.Effect<void>
}

export class LinqServerState extends EffectContext.Service<
  LinqServerState,
  LinqServerStateApi
>()("@outer/plugin-linq/LinqServerState") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* LinqServerConfig
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(config.stateDir, { recursive: true })
      const states = new Map<string, LineState>()
      const fileOf = (accountId: string) =>
        path.join(config.stateDir, `${accountId}.json`)

      const load = (accountId: string) =>
        Effect.gen(function* () {
          const known = states.get(accountId)
          if (known !== undefined) return known
          const read = yield* fs.readFileString(fileOf(accountId)).pipe(
            Effect.map((text) =>
              Schema.decodeUnknownOption(
                Schema.fromJsonString(LineStateSchema),
              )(text),
            ),
            Effect.orElseSucceed(() => Option.none<LineState>()),
          )
          const state = Option.getOrElse(read, () => emptyState)
          states.set(accountId, state)
          return state
        })

      const save = (accountId: string, state: LineState) =>
        Effect.gen(function* () {
          states.set(accountId, state)
          const file = fileOf(accountId)
          yield* fs.writeFileString(`${file}.next`, JSON.stringify(state))
          yield* fs.rename(`${file}.next`, file)
        }).pipe(Effect.ignore)

      return LinqServerState.of({
        lastSeenAt: (accountId) =>
          load(accountId).pipe(Effect.map((state) => state.lastSeenAt)),
        handled: (accountId, messageId) =>
          load(accountId).pipe(
            Effect.map((state) => state.handled.includes(messageId)),
          ),
        markHandled: (accountId, messageId) =>
          Effect.gen(function* () {
            const state = yield* load(accountId)
            const pending = (state.pending ?? []).filter(
              (text) => text.messageId !== messageId,
            )
            if (
              state.handled.includes(messageId) &&
              pending.length === (state.pending ?? []).length
            )
              return
            yield* save(accountId, {
              ...state,
              handled: state.handled.includes(messageId)
                ? state.handled
                : [...state.handled, messageId].slice(-KEPT_HANDLED),
              pending,
            })
          }),
        settledFor: (accountId, messageId) =>
          load(accountId).pipe(
            Effect.map(
              (state) =>
                state.settled?.find((text) => text.messageId === messageId)
                  ?.spaces,
            ),
          ),
        settle: (accountId, messageId, spaces) =>
          Effect.gen(function* () {
            const state = yield* load(accountId)
            const settled = state.settled ?? []
            const known = settled.find((text) => text.messageId === messageId)
            const added = spaces.filter(
              (spaceId) => known?.spaces.includes(spaceId) !== true,
            )
            if (known !== undefined && added.length === 0) return
            yield* save(accountId, {
              ...state,
              settled: [
                ...settled.filter((text) => text.messageId !== messageId),
                { messageId, spaces: [...(known?.spaces ?? []), ...added] },
              ].slice(-KEPT_HANDLED),
            })
          }),
        pending: (accountId) =>
          load(accountId).pipe(Effect.map((state) => state.pending ?? [])),
        keepPending: (accountId, text) =>
          Effect.gen(function* () {
            const state = yield* load(accountId)
            yield* save(accountId, {
              ...state,
              pending: [
                ...(state.pending ?? []).filter(
                  (held) => held.messageId !== text.messageId,
                ),
                text,
              ].slice(-KEPT_PENDING),
            })
          }),
        seen: (accountId, at) =>
          Effect.gen(function* () {
            const state = yield* load(accountId)
            if (state.lastSeenAt !== null && state.lastSeenAt >= at) return
            yield* save(accountId, { ...state, lastSeenAt: at })
          }),
      })
    }),
  )
}

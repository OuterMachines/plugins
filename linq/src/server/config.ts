import { Effect, Context as EffectContext, Layer, Schema } from "effect"
import { type LinqAddresses, LinqAddressesSchema } from "#linq/addresses"

const LinqLineSchema = Schema.Struct({
  accountId: Schema.String,
  phone: Schema.String,
  key: Schema.String,
  spaces: Schema.Array(
    Schema.Struct({
      spaceId: Schema.String,
      spaceSlug: Schema.String,
      spaceName: Schema.String,
    }),
  ),
})
export type LinqLine = Schema.Schema.Type<typeof LinqLineSchema>

const decodeLines = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(LinqLineSchema)),
)
const decodeAddresses = Schema.decodeUnknownSync(
  Schema.fromJsonString(LinqAddressesSchema),
)

interface LinqServerConfigApi {
  readonly lines: ReadonlyArray<LinqLine>
  readonly addresses: LinqAddresses
  readonly stateDir: string
  readonly downloadDir: string
}

export class LinqServerConfig extends EffectContext.Service<
  LinqServerConfig,
  LinqServerConfigApi
>()("@outer/plugin-linq/LinqServerConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => {
      const lines = decodeLines(process.env.OUTER_LINQ_LINES || "[]")
      const stateDir = process.env.OUTER_LINQ_STATE_DIR || ""
      const downloadDir = process.env.OUTER_LINQ_DOWNLOAD_DIR || ""
      if (lines.length === 0 || !stateDir || !downloadDir)
        throw new Error(
          "The Linq app requires OUTER_LINQ_LINES with at least one account, OUTER_LINQ_STATE_DIR and OUTER_LINQ_DOWNLOAD_DIR",
        )
      return LinqServerConfig.of({
        lines,
        addresses: decodeAddresses(process.env.OUTER_LINQ_ADDRESSES || "{}"),
        stateDir,
        downloadDir,
      })
    }),
  )
}

import { Data, Effect, Schema } from "effect"
import type {
  CodexAppServerConnection,
  CodexAppServerError,
} from "#codex/codex-app-server"

const CODEX_CODE_MODE_FEATURE = "code_mode"
const CODEX_CODE_MODE_ONLY_FEATURE = "code_mode_only"
type CodexCodeModeUnavailableReason = "flag_unknown" | "flag_not_applied"

class CodexCodeModeUnavailable extends Data.TaggedError(
  "CodexCodeModeUnavailable",
)<{
  readonly reason: CodexCodeModeUnavailableReason
  readonly flag: string
  readonly sentence: string
}> {
  get code() {
    return `codex_code_mode_${this.reason}`
  }

  override get message() {
    return `${this.code}: ${this.sentence}`
  }
}

const CodexFeatureSchema = Schema.Struct({
  name: Schema.String,
  stage: Schema.String,
  enabled: Schema.Boolean,
})
type CodexFeature = Schema.Schema.Type<typeof CodexFeatureSchema>

const CodexFeaturePageSchema = Schema.Struct({
  data: Schema.Array(CodexFeatureSchema),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
})

function unavailable(
  reason: CodexCodeModeUnavailableReason,
  sentence: string,
  flag: string = CODEX_CODE_MODE_FEATURE,
): CodexCodeModeUnavailable {
  return new CodexCodeModeUnavailable({ reason, flag, sentence })
}

export function listCodexFeatures(
  connection: CodexAppServerConnection,
  threadId?: string,
): Effect.Effect<
  ReadonlyMap<string, CodexFeature>,
  CodexCodeModeUnavailable | CodexAppServerError
> {
  return Effect.gen(function* () {
    const features = new Map<string, CodexFeature>()
    let cursor: string | null | undefined
    do {
      const page = yield* connection
        .request(
          "experimentalFeature/list",
          Object.fromEntries(
            [
              ["threadId", threadId],
              ["cursor", cursor],
            ].flatMap(([key, value]) => (value ? [[key, value]] : [])),
          ),
        )
        .pipe(
          Effect.catchTag("CodexRpcResponseError", (error) =>
            Effect.fail(
              unavailable(
                "flag_unknown",
                `This Codex cannot list its feature flags (${error.message}), so Outer cannot verify which tools it enabled.`,
              ),
            ),
          ),
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(CodexFeaturePageSchema)(result).pipe(
              Effect.mapError(() =>
                unavailable(
                  "flag_unknown",
                  "This Codex listed its feature flags in a form Outer does not read, so Outer cannot verify which tools it enabled.",
                ),
              ),
            ),
          ),
        )
      for (const feature of page.data) features.set(feature.name, feature)
      cursor = page.nextCursor
    } while (cursor)
    return features
  })
}

export function requireCodexCodeModeOff(
  features: ReadonlyMap<string, CodexFeature>,
): Effect.Effect<void, CodexCodeModeUnavailable> {
  const on = [CODEX_CODE_MODE_FEATURE, CODEX_CODE_MODE_ONLY_FEATURE].find(
    (flag) => features.get(flag)?.enabled === true,
  )
  return on === undefined
    ? Effect.void
    : Effect.fail(
        unavailable(
          "flag_not_applied",
          `This Codex kept "${on}" on for the thread, so Outer cannot provide a single program runtime.`,
        ),
      )
}

export const codexCodeModeOff = {
  "features.code_mode": false,
  "features.code_mode_only": false,
  "features.code_mode_host": false,
  "features.code_mode_tool_search": false,
}

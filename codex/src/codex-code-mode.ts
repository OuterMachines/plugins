import { Data, Effect, Schema } from "effect"
import type {
  CodexAppServerConnection,
  CodexAppServerError,
} from "#codex/codex-app-server"

const CODEX_CODE_MODE_FEATURE = "code_mode"
const CODEX_CODE_MODE_HOST_FEATURE = "code_mode_host"
const CODEX_CODE_MODE_ONLY_FEATURE = "code_mode_only"
const CODEX_CODE_MODE_TOOL_SEARCH_FEATURE = "code_mode_tool_search"

type CodexCodeModeUnavailableReason =
  | "flag_unknown"
  | "flag_removed"
  | "flag_not_applied"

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
                `This Codex cannot list its feature flags (${error.message}), so Outer cannot confirm its code mode is set as this Space needs.`,
              ),
            ),
          ),
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(CodexFeaturePageSchema)(result).pipe(
              Effect.mapError(() =>
                unavailable(
                  "flag_unknown",
                  "This Codex listed its feature flags in a form Outer does not read, so Outer cannot confirm its code mode is set as this Space needs.",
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

function requireFlagListed(
  features: ReadonlyMap<string, CodexFeature>,
  flag: string,
): Effect.Effect<void, CodexCodeModeUnavailable> {
  const listed = features.get(flag)
  if (listed === undefined)
    return Effect.fail(
      unavailable(
        "flag_unknown",
        `This Codex has no "${flag}" feature flag, so it cannot run the code mode this Space runs it in.`,
        flag,
      ),
    )
  if (listed.stage === "removed")
    return Effect.fail(
      unavailable(
        "flag_removed",
        `This Codex retired its "${flag}" feature flag, so it cannot run the code mode this Space runs it in.`,
        flag,
      ),
    )
  return Effect.void
}

function requireCodexCodeModeFlag(
  features: ReadonlyMap<string, CodexFeature>,
): Effect.Effect<void, CodexCodeModeUnavailable> {
  return requireFlagListed(features, CODEX_CODE_MODE_FEATURE).pipe(
    Effect.andThen(requireFlagListed(features, CODEX_CODE_MODE_HOST_FEATURE)),
    Effect.andThen(
      requireFlagListed(features, CODEX_CODE_MODE_TOOL_SEARCH_FEATURE),
    ),
  )
}

export function requireCodexCodeModeApplied(
  features: ReadonlyMap<string, CodexFeature>,
): Effect.Effect<void, CodexCodeModeUnavailable> {
  return requireCodexCodeModeFlag(features).pipe(
    Effect.andThen(
      features.get(CODEX_CODE_MODE_FEATURE)?.enabled === true
        ? Effect.void
        : Effect.fail(
            unavailable(
              "flag_not_applied",
              `This Codex did not switch on "${CODEX_CODE_MODE_FEATURE}" for the thread, so it would have run with direct tools instead of the code mode this Space runs it in.`,
            ),
          ),
    ),
    Effect.andThen(
      features.get(CODEX_CODE_MODE_TOOL_SEARCH_FEATURE)?.enabled === true
        ? Effect.void
        : Effect.fail(
            unavailable(
              "flag_not_applied",
              `This Codex did not switch on "${CODEX_CODE_MODE_TOOL_SEARCH_FEATURE}" for the thread, so a tool Outer leaves out of its code mode's declarations could not be found with its arguments.`,
              CODEX_CODE_MODE_TOOL_SEARCH_FEATURE,
            ),
          ),
    ),
  )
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
          `This Codex kept "${on}" on for the thread, so it would have run in its code mode although this Space runs it without one.`,
        ),
      )
}

type CodexCodeModeThreadConfig =
  | {
      readonly "features.code_mode": true
      readonly "features.code_mode_tool_search": true
      readonly "features.code_mode_host": {
        readonly enabled: true
        readonly disable_in_process_fallback: true
      }
    }
  | {
      readonly "features.code_mode": false
      readonly "features.code_mode_only": false
    }

export function codexCodeModeThreadConfig(
  codeMode: boolean,
): CodexCodeModeThreadConfig {
  return codeMode
    ? {
        "features.code_mode": true,
        "features.code_mode_tool_search": true,
        "features.code_mode_host": {
          enabled: true,
          disable_in_process_fallback: true,
        },
      }
    : { "features.code_mode": false, "features.code_mode_only": false }
}

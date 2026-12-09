import {
  CODEX_AMBIENT_HOST_ENVIRONMENT_NAMES,
  type CodexAuthMode,
  codexAmbientEnvironment,
  codexAuthModeForRoute,
  CodexEnvironmentError,
  codexIsolatedConfig,
  codexIsolatedDirectories,
  codexIsolatedEnvironment,
  type CodexSpawnEnvironment,
  prepareCodexIsolatedHome,
} from "#codex/codex-environment"
import type { CodexHandshake } from "#codex/codex-app-server"
import {
  CODEX_VERSION_CEILING,
  classifyCodexVersion,
  codexVersionUnsupported,
  type HarnessVersionUnsupported,
} from "#codex/version-policy"
import {
  type ExecutorConfiguration,
  ExecutorRefusal,
} from "@outer/processor/executor"
import { harnessHostEnvironment } from "@outer/services/execution-host"
import type {
  ProcessorHarnessModelTransportRuntime,
  ProcessorHarnessRuntimePackResolution,
  ProcessorHarnessRuntimePacks,
} from "@outer/processor/harness-runtime"
import type { ProcessorModelTransportRoute } from "@outer/processor/model-transport"
import { Data, Effect, Option, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

export const CODEX_RUNTIME_PACK_ID = "openai.codex"
export const CODEX_RUNTIME_PACK_ENTRYPOINT = "codex"

type JsonValue = Schema.Schema.Type<typeof Schema.Json>

const RuntimePackFailureSchema = Schema.Struct({
  _tag: Schema.Literal("ProcessorHarnessRuntimePackError"),
  code: Schema.NonEmptyString,
  message: Schema.String,
})
const decodeRuntimePackFailure = Schema.decodeUnknownOption(
  RuntimePackFailureSchema,
)

class CodexProcessorError extends Data.TaggedError("CodexProcessorError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type CodexProcessorDependencies = {
  readonly hostEnvironment: Effect.Effect<
    Readonly<Record<string, string | undefined>>
  >
  readonly now: () => Date
  readonly versionCeiling: string | null
}

export const defaultCodexProcessorDependencies: CodexProcessorDependencies = {
  hostEnvironment: harnessHostEnvironment(CODEX_AMBIENT_HOST_ENVIRONMENT_NAMES),
  now: () => new Date(),
  versionCeiling: CODEX_VERSION_CEILING,
}

type CodexPosture =
  | {
      readonly kind: "brokered"
      readonly authMode: CodexAuthMode
      readonly codexHome: string
      readonly spawn: CodexSpawnEnvironment
    }
  | { readonly kind: "ambient"; readonly spawn: CodexSpawnEnvironment }

type CodexPostureInput = {
  readonly folder: string
  readonly route: ProcessorModelTransportRoute | undefined
  readonly endpointBaseUrl: string
  readonly tokenEndpointBaseUrl: string
}

const CodexTokenUsageNotificationSchema = Schema.Struct({
  tokenUsage: Schema.Struct({
    last: Schema.Struct({
      totalTokens: Schema.Number,
      inputTokens: Schema.Number,
      cachedInputTokens: Schema.Number,
      outputTokens: Schema.Number,
    }),
  }),
})

const CAUSES_SHOWN = 4

function causeMessages(cause: unknown) {
  const messages: Array<string> = []
  let current: unknown = cause
  while (current instanceof Error && messages.length < CAUSES_SHOWN) {
    const text = current.message.trim()
    if (text.length > 0 && !messages.includes(text)) messages.push(text)
    current = current.cause
  }
  return messages
}

export function processorFailure(message: string, cause?: unknown) {
  if (cause === undefined) return new CodexProcessorError({ message })
  const told = causeMessages(cause)
  return new CodexProcessorError({
    message:
      told.length === 0
        ? message
        : `${message.replace(/\.$/u, "")}: ${told.join(" ")}`,
    cause,
  })
}

export function codexRefusal(error: {
  readonly message: string
  readonly reason?: string
}) {
  return new ExecutorRefusal({
    code:
      error.reason === undefined
        ? "codex_unavailable"
        : `codex_${error.reason}`,
    message: error.message,
  })
}

export function codexPostureRoute(
  configuration: Pick<ExecutorConfiguration, "executorClass" | "route">,
  resolution: Pick<ProcessorHarnessRuntimePackResolution, "source">,
): Effect.Effect<
  ProcessorModelTransportRoute | undefined,
  CodexProcessorError | CodexEnvironmentError
> {
  if (
    configuration.executorClass === "boundary_verified" &&
    resolution.source === "host_ambient"
  )
    return Effect.fail(
      processorFailure(
        "Isolated Codex must run a delivered Codex, never the owner's installed copy.",
      ),
    )
  if (configuration.route === undefined)
    return Effect.fail(
      new CodexEnvironmentError({
        reason: "route_unavailable",
        message:
          "Codex has no connected ChatGPT or OpenAI API key route for this run. Connect one, then try again.",
      }),
    )
  return Effect.succeed(configuration.route)
}

function runtimePackResolutionFailure(cause: unknown): CodexProcessorError {
  const failure = decodeRuntimePackFailure(cause)
  return processorFailure(
    Option.isSome(failure)
      ? `Codex could not resolve its ${CODEX_RUNTIME_PACK_ID} runtime pack (${failure.value.code}): ${failure.value.message}`
      : `Codex could not resolve its ${CODEX_RUNTIME_PACK_ID} runtime pack: ${cause instanceof Error && cause.message ? cause.message : String(cause)}`,
    cause,
  )
}

export function resolveCodexPack(
  runtimePacks: ProcessorHarnessRuntimePacks,
  versionCeiling: string | null,
): Effect.Effect<
  ProcessorHarnessRuntimePackResolution,
  HarnessVersionUnsupported | CodexProcessorError
> {
  return Effect.gen(function* () {
    const resolution = yield* Effect.tryPromise({
      try: () =>
        runtimePacks.resolve({
          packId: CODEX_RUNTIME_PACK_ID,
          entrypoint: CODEX_RUNTIME_PACK_ENTRYPOINT,
        }),
      catch: runtimePackResolutionFailure,
    })
    const unsupported = classifyCodexVersion(resolution.version, versionCeiling)
    if (unsupported !== null)
      return yield* codexVersionUnsupported({
        reason: unsupported,
        observedVersion: resolution.version,
        ceiling: versionCeiling,
      })
    return resolution
  })
}

export function acquireCodexModelEndpoint(
  model: ProcessorHarnessModelTransportRuntime | undefined,
  routeId: string,
) {
  const serveHttp = model?.serveHttp
  if (!serveHttp)
    return Effect.fail(
      new CodexEnvironmentError({
        reason: "endpoint_unavailable",
        message:
          "Codex on Outer's model routes needs the in-runtime model endpoint, and this runtime does not provide one.",
      }),
    )
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveHttp({ adapterId: "openai.responses.http", routeId }),
      catch: (cause) =>
        new CodexEnvironmentError({
          reason: "endpoint_unavailable",
          message: "Outer could not open the model endpoint for Codex.",
          cause,
        }),
    }),
    (endpoint) =>
      Effect.promise(() => endpoint.close()).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Codex's model endpoint did not close.", { cause }),
        ),
      ),
  )
}

export function resolveCodexPosture(
  input: CodexPostureInput,
  dependencies: CodexProcessorDependencies,
): Effect.Effect<CodexPosture, CodexEnvironmentError, FileSystem | Path> {
  return Effect.gen(function* () {
    const route = input.route
    if (route === undefined) {
      const spawn = yield* codexAmbientEnvironment(
        yield* dependencies.hostEnvironment,
      )
      return { kind: "ambient", spawn } satisfies CodexPosture
    }
    const authMode = yield* codexAuthModeForRoute(route.routeId)
    const pathApi = yield* Path
    const directories = codexIsolatedDirectories(pathApi, input.folder)
    yield* prepareCodexIsolatedHome(
      directories,
      codexIsolatedConfig(input.endpointBaseUrl, authMode),
      authMode,
      dependencies.now().toISOString(),
    )
    return {
      kind: "brokered",
      authMode,
      codexHome: directories.codexHome,
      spawn: codexIsolatedEnvironment(
        directories,
        authMode,
        input.tokenEndpointBaseUrl,
      ),
    } satisfies CodexPosture
  })
}

export function verifyBrokeredHandshake(
  posture: Extract<CodexPosture, { readonly kind: "brokered" }>,
  handshake: CodexHandshake,
): Effect.Effect<void, CodexEnvironmentError, FileSystem> {
  const reported = handshake.codexHome
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const canonical = (path: string) =>
      fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path))
    if (
      reported === undefined ||
      (yield* canonical(reported)) !== (yield* canonical(posture.codexHome))
    )
      yield* new CodexEnvironmentError({
        reason: "config_mismatch",
        message:
          "Codex started with a different home than the one Outer prepared; Outer stopped it before it could reach a model.",
        mismatches: ["codex_home"],
      })
  })
}

export function recordTokenUsage(
  model: ProcessorHarnessModelTransportRuntime | undefined,
  params: JsonValue | undefined,
) {
  if (!model) return
  const decoded = Schema.decodeUnknownOption(CodexTokenUsageNotificationSchema)(
    params,
  )
  if (Option.isNone(decoded)) return
  const last = decoded.value.tokenUsage.last
  model.recordModelUsage({
    inputTokens: Math.max(0, Math.trunc(last.inputTokens)),
    outputTokens: Math.max(0, Math.trunc(last.outputTokens)),
    cacheRead: Math.max(0, Math.trunc(last.cachedInputTokens)),
    totalTokens: Math.max(0, Math.trunc(last.totalTokens)),
  })
}

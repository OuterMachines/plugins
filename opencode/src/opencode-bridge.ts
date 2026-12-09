import type {
  ExecutorAfterCompaction,
  ExecutorPorts,
} from "@outer/processor/executor"
import {
  OPENCODE_NO_PLACE,
  type OpenCodePlaces,
} from "#opencode/opencode-places"
import { Deferred, Effect, Layer, Option, Schema, Scope } from "effect"
import {
  HttpRouter,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"

type Json = Schema.Schema.Type<typeof Schema.Json>
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecordSchema)

const BeforeSchema = Schema.Struct({
  tool: Schema.NonEmptyString,
  callId: Schema.NonEmptyString,
  input: Schema.optional(Schema.Json),
  hooksChange: Schema.optional(Schema.Literal(true)),
})
const PlaceSchema = Schema.Struct({
  tool: Schema.NonEmptyString,
  callId: Schema.NonEmptyString,
  place: Schema.NonEmptyString,
  inUse: Schema.optional(Schema.Boolean),
  input: JsonRecordSchema,
})
const PlaceArgumentSchema = Schema.Struct({
  place: Schema.NonEmptyString,
})
const decodePlaceArgument = Schema.decodeUnknownOption(PlaceArgumentSchema)
const AfterSchema = Schema.Struct({
  callId: Schema.NonEmptyString,
  result: Schema.optional(Schema.Json),
})
const OpenCodeToolResultSchema = Schema.Struct({
  output: Schema.optional(Schema.Json),
  content: Schema.optional(
    Schema.Union([
      Schema.String,
      Schema.Array(
        Schema.Union([
          Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
          Schema.Struct({
            type: Schema.Literal("file"),
            uri: Schema.String,
            mime: Schema.String,
            name: Schema.optional(Schema.String),
          }),
        ]),
      ),
    ]),
  ),
  metadata: Schema.optional(JsonRecordSchema),
})
function argumentsOf(input: Json | undefined): JsonRecord {
  if (input === undefined) return {}
  return Option.getOrElse(decodeJsonRecord(input), () => ({ input }))
}

function readBody<A>(
  request: HttpServerRequest.HttpServerRequest,
  schema: Schema.Codec<A, Json>,
) {
  return request.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))
}

export type OpenCodeBridge = {
  readonly url: string
  readonly outerToolsListed: Deferred.Deferred<void>
}

export function startOpenCodeBridge(input: {
  readonly ports: Pick<
    ExecutorPorts,
    | "authorizeNativeTool"
    | "recordNativeToolResult"
    | "hookNativeToolResult"
    | "serveLocalHttp"
  >
  readonly afterCompaction?: () => ExecutorAfterCompaction | undefined
  readonly places?: OpenCodePlaces
  readonly placeTools?: ReadonlyArray<string>
}): Effect.Effect<OpenCodeBridge, Error, Scope.Scope> {
  return Effect.gen(function* () {
    const token = yield* Effect.gen(function* () {
      return yield* (yield* Crypto.Crypto).randomUUIDv4
    }).pipe(Effect.provide(NodeCrypto.layer))
    const route = `/outer/${token}` as const
    const outerToolsListed = yield* Deferred.make<void>()
    const placeTools = new Set(input.placeTools ?? [])
    const described = HttpRouter.add("POST", `${route}/env`, () =>
      Effect.gen(function* () {
        const places = input.places
        if (places === undefined) return HttpServerResponse.jsonUnsafe({})
        return HttpServerResponse.jsonUnsafe(
          yield* places.describe(`outer-env:${token}`),
        )
      }),
    )
    const asking = HttpRouter.add("POST", `${route}/asking`, () =>
      (input.places?.startToolServer ?? Effect.void).pipe(
        Effect.as(HttpServerResponse.jsonUnsafe({})),
      ),
    )
    const listed = HttpRouter.add("POST", `${route}/listed`, () =>
      Deferred.succeed(outerToolsListed, undefined).pipe(
        Effect.as(HttpServerResponse.jsonUnsafe({})),
      ),
    )
    const before = HttpRouter.add("POST", `${route}/before`, (request) =>
      Effect.gen(function* () {
        const call = yield* readBody(request, BeforeSchema)
        const places = input.places
        const place =
          places !== undefined && placeTools.has(call.tool)
            ? (Option.getOrUndefined(decodePlaceArgument(call.input))?.place ??
              places.defaultPlace)
            : undefined
        if (placeTools.has(call.tool) && place === undefined)
          return HttpServerResponse.jsonUnsafe({
            allowed: false,
            message: OPENCODE_NO_PLACE,
          })
        const where =
          places === undefined || place === undefined
            ? ({ kind: "local" } as const)
            : yield* places.where(place, call.callId, call.tool)
        if (where.kind === "refused")
          return HttpServerResponse.jsonUnsafe({
            allowed: false,
            message: where.message,
          })
        const changes = call.hooksChange === true ? true : undefined
        const decision = yield* Effect.tryPromise(() =>
          input.ports.authorizeNativeTool({
            toolName: call.tool,
            toolCallId: call.callId,
            arguments: argumentsOf(call.input),
            runsChangedInput: changes,
            returnsChangedResult: changes,
            place: where.kind === "place" ? place : undefined,
          }),
        ).pipe(
          Effect.map((decided) =>
            decided.decision !== "allow"
              ? { allowed: false, message: decided.message }
              : decided.changedArguments === undefined
                ? { allowed: true }
                : { allowed: true, input: decided.changedArguments },
          ),
          Effect.orElseSucceed(() => ({
            allowed: false,
            message: "The permission check could not finish.",
          })),
        )
        return HttpServerResponse.jsonUnsafe(decision)
      }),
    )
    const after = HttpRouter.add("POST", `${route}/after`, (request) =>
      Effect.gen(function* () {
        const call = yield* readBody(request, AfterSchema)
        const recorded = yield* Effect.tryPromise({
          try: () =>
            input.ports.recordNativeToolResult({ toolCallId: call.callId }),
          catch: (cause) =>
            cause instanceof Error ? cause : new Error(String(cause)),
        }).pipe(Effect.result)
        if (recorded._tag === "Failure")
          return HttpServerResponse.text(
            `Outer could not record this call's result: ${recorded.failure.message}`,
            { status: 500 },
          )
        if (call.result === undefined) return HttpServerResponse.jsonUnsafe({})
        const hooked = yield* Effect.tryPromise(() =>
          input.ports.hookNativeToolResult({
            toolCallId: call.callId,
            result: call.result,
          }),
        ).pipe(
          Effect.orElseSucceed(() => ({
            kind: "failed" as const,
            message:
              "Outer could not run this Space's tool-call hooks on this call's result, so it was replaced with this error.",
          })),
        )
        if (hooked.kind === "unchanged")
          return HttpServerResponse.jsonUnsafe({})
        if (hooked.kind === "failed")
          return HttpServerResponse.jsonUnsafe({ error: hooked.message })
        return HttpServerResponse.jsonUnsafe(
          Option.match(
            Schema.decodeUnknownOption(OpenCodeToolResultSchema)(hooked.result),
            {
              onNone: () => ({
                error:
                  "A plugin's after hook changed this call's result into one OpenCode cannot return, so it was replaced with this error.",
              }),
              onSome: (result) => ({ result }),
            },
          ),
        )
      }),
    )
    const placeRoute = HttpRouter.add("POST", `${route}/place`, (request) =>
      Effect.gen(function* () {
        const call = yield* readBody(request, PlaceSchema)
        const places = input.places
        if (places === undefined || !placeTools.has(call.tool))
          return HttpServerResponse.jsonUnsafe({
            error: `OpenCode's ${call.tool} cannot reach the ${call.place} place from here, so nothing ran.`,
          })
        const controller = new AbortController()
        const { inUse, ...asked } = call
        const answer = yield* places
          .run({
            ...asked,
            place:
              inUse === true
                ? (places.defaultPlace ?? asked.place)
                : asked.place,
            signal: controller.signal,
          })
          .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
        return HttpServerResponse.jsonUnsafe(answer)
      }),
    )
    const restore = HttpRouter.add("POST", `${route}/restore`, () =>
      Effect.sync(() => {
        const afterCompaction = input.afterCompaction?.()
        return HttpServerResponse.jsonUnsafe(
          afterCompaction === undefined ? {} : { given: afterCompaction.given },
        )
      }),
    )
    const web = HttpRouter.toWebHandler(
      Layer.mergeAll(
        listed,
        described,
        asking,
        before,
        after,
        placeRoute,
        restore,
      ),
      { disableLogger: true },
    )
    const endpoint = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          input.ports.serveLocalHttp((request) => web.handler(request)),
        catch: (cause) =>
          new Error("Outer could not open OpenCode's tool bridge.", { cause }),
      }),
      (served) =>
        Effect.promise(() =>
          served.close().then(web.dispose, web.dispose),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("OpenCode's tool bridge did not close.", {
              cause,
            }),
          ),
        ),
    )
    return { url: `${endpoint.baseUrl}${route}`, outerToolsListed }
  })
}

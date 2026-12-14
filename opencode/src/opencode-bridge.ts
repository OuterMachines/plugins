import type {
  ExecutorAfterCompaction,
  ExecutorPorts,
} from "@outer/processor/executor"
import { Deferred, Effect, Layer, Scope } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"

export type OpenCodeBridge = {
  readonly url: string
  readonly outerToolsListed: Deferred.Deferred<void>
}

export function startOpenCodeBridge(input: {
  readonly ports: Pick<ExecutorPorts, "serveLocalHttp">
  readonly afterCompaction?: () => ExecutorAfterCompaction | undefined
}): Effect.Effect<OpenCodeBridge, Error, Scope.Scope> {
  return Effect.gen(function* () {
    const token = yield* Effect.gen(function* () {
      return yield* (yield* Crypto.Crypto).randomUUIDv4
    }).pipe(Effect.provide(NodeCrypto.layer))
    const route = `/outer/${token}` as const
    const outerToolsListed = yield* Deferred.make<void>()
    const listed = HttpRouter.add("POST", `${route}/listed`, () =>
      Deferred.succeed(outerToolsListed, undefined).pipe(
        Effect.as(HttpServerResponse.jsonUnsafe({})),
      ),
    )
    const restore = HttpRouter.add("POST", `${route}/restore`, () =>
      Effect.sync(() => {
        const afterCompaction = input.afterCompaction?.()
        return HttpServerResponse.jsonUnsafe(
          afterCompaction === undefined ? {} : { given: afterCompaction.given },
        )
      }),
    )
    const web = HttpRouter.toWebHandler(Layer.mergeAll(listed, restore), {
      disableLogger: true,
    })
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

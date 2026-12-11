import { openCodeSelectedModelId } from "#opencode/opencode-session"
import { OPENCODE_DEFAULT_MODEL_ID } from "#opencode/config"
import { launchOpenCode } from "#opencode/opencode-launch"
import {
  openCodeRequest,
  startOpenCodeAgainIfItEnds,
  subscribeOpenCodeEvents,
  whileOpenCodeRuns,
} from "#opencode/opencode-server"
import { openCodeModel } from "#opencode/opencode-session"
import {
  makeOpenCodeLlmTurn,
  type OpenCodeLlmTurnEnd,
} from "#opencode/opencode-transcript"
import type { ProcessorLlmSession } from "@outer/processor"
import type { ExecutorDefinition } from "@outer/processor/executor"
import { llmRefusalCodeOf, llmRefusalMessage } from "@outer/services/model"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Deferred, Effect, Exit, Layer, Schema, Scope } from "effect"

const openCodeLlmLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

const SessionSchema = Schema.Struct({
  data: Schema.Struct({ id: Schema.NonEmptyString }),
})

type LlmTurnHandler = ReturnType<typeof makeOpenCodeLlmTurn>

type OpenCodeLlmSessionInput = Parameters<
  NonNullable<ExecutorDefinition["llm"]>
>[0]

export function openOpenCodeLlmSession(
  session: OpenCodeLlmSessionInput,
): Promise<ProcessorLlmSession> {
  const ports = session.ports
  return Effect.gen(function* () {
    if (session.speed !== null)
      return yield* Effect.fail(
        new Error(
          llmRefusalMessage(
            "llm_harness_refused",
            "OpenCode cannot run llm() at a chosen speed.",
          ),
        ),
      )
    const scope = yield* Scope.make()
    return yield* Effect.gen(function* () {
      const { server, route } = yield* launchOpenCode({
        ports,
        routeId: session.configuration.route?.routeId,
        processorDir: session.workspace.processorDir,
        directoryName: "opencode-llm",
        cwd: session.workspace.primaryDir,
        outer: [],
        keep: [],
        codeMode: false,
        systemPrompt: "",
        outputLimit: session.maxTokens ?? null,
      })
      const turns = new Map<string, LlmTurnHandler>()
      const lost = new Set<(message: string) => void>()
      let lostMessage: string | undefined
      const markLost = (message: string) => {
        lostMessage ??= message
        for (const fail of lost) fail(lostMessage)
      }
      const model = yield* whileOpenCodeRuns(
        server,
        Effect.gen(function* () {
          yield* subscribeOpenCodeEvents(
            server,
            (event) => {
              for (const handler of turns.values()) handler.handle(event)
            },
            (message) => {
              markLost(message)
            },
          )
          return yield* openCodeModel({
            server,
            provider: route.provider,
            modelId: yield* openCodeSelectedModelId(
              session.model === OPENCODE_DEFAULT_MODEL_ID
                ? undefined
                : session.model,
              route.routeId,
            ),
          })
        }),
      )
      if (
        session.thinking !== null &&
        !model.variants.includes(session.thinking)
      )
        return yield* Effect.fail(
          new Error(
            llmRefusalMessage(
              "llm_harness_refused",
              `OpenCode's ${model.id} model has no ${session.thinking} thinking level.`,
            ),
          ),
        )
      const modelRef = {
        providerID: model.providerID,
        id: model.id,
        ...(session.thinking === null ? {} : { variant: session.thinking }),
      }
      let exited = false
      void server.exited.then(() => {
        exited = true
        markLost("OpenCode's server exited before llm() completed.")
      })
      const transport = ports.model
      const canceled = Effect.fail(
        new Error(llmRefusalMessage("llm_canceled", "llm() was canceled.")),
      )
      const answer = (end: OpenCodeLlmTurnEnd) =>
        end.kind === "answered"
          ? Effect.succeed(end.text)
          : Effect.fail(
              new Error(
                end.kind === "interrupted"
                  ? llmRefusalMessage("llm_canceled", "llm() was canceled.")
                  : llmRefusalMessage("llm_failed", end.message),
              ),
            )
      const turn = (input: {
        readonly prompt: string
        readonly maxTokens?: number
        readonly signal: AbortSignal
      }) =>
        Effect.gen(function* () {
          if (input.maxTokens !== session.maxTokens)
            return yield* Effect.fail(
              new Error(
                llmRefusalMessage(
                  "llm_harness_refused",
                  `This OpenCode llm() session caps output at ${session.maxTokens} tokens, not ${input.maxTokens}.`,
                ),
              ),
            )
          if (input.signal.aborted) return yield* canceled
          if (exited || lostMessage !== undefined)
            return yield* Effect.fail(
              new Error(
                llmRefusalMessage(
                  "llm_failed",
                  lostMessage ?? "OpenCode's server is no longer running.",
                ),
              ),
            )
          const created = yield* openCodeRequest(
            server,
            "POST",
            "/api/session",
            {
              location: { directory: server.directory },
              model: modelRef,
              title: "llm()",
            },
          ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SessionSchema)))
          const sessionId = created.data.id
          const ended = yield* Deferred.make<OpenCodeLlmTurnEnd>()
          const fail = (message: string) =>
            Deferred.doneUnsafe(
              ended,
              Effect.succeed({ kind: "failed", message }),
            )
          turns.set(
            sessionId,
            makeOpenCodeLlmTurn({
              sessionId,
              onModelTurn: () => {
                transport?.beginModelTurn()
              },
              onUsage: (usage) => transport?.recordModelUsage(usage),
              onEnded: (end) => Deferred.doneUnsafe(ended, Effect.succeed(end)),
            }),
          )
          lost.add(fail)
          const sessionPath = `/api/session/${encodeURIComponent(sessionId)}`
          let abortGrace: ReturnType<typeof setTimeout> | undefined
          const settleInterrupted = () => {
            Deferred.doneUnsafe(
              ended,
              Effect.succeed({ kind: "interrupted" as const }),
            )
          }
          const interrupt = () => {
            abortGrace = setTimeout(settleInterrupted, 1_500)
            abortGrace.unref?.()
            void Effect.runPromise(
              openCodeRequest(server, "POST", `${sessionPath}/interrupt`).pipe(
                Effect.catch(() => Effect.sync(settleInterrupted)),
              ),
            )
          }
          input.signal.addEventListener("abort", interrupt, { once: true })
          return yield* (
            input.signal.aborted
              ? canceled
              : lostMessage !== undefined
                ? Effect.fail(
                    new Error(llmRefusalMessage("llm_failed", lostMessage)),
                  )
                : openCodeRequest(server, "POST", `${sessionPath}/prompt`, {
                    text: session.system.trim()
                      ? `${session.system}\n\n${input.prompt}`
                      : input.prompt,
                  }).pipe(
                    Effect.andThen(Deferred.await(ended)),
                    Effect.flatMap(answer),
                  )
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (abortGrace !== undefined) clearTimeout(abortGrace)
                input.signal.removeEventListener("abort", interrupt)
                turns.delete(sessionId)
                lost.delete(fail)
              }),
            ),
          )
        }).pipe(
          Effect.mapError((cause) =>
            input.signal.aborted
              ? new Error(
                  llmRefusalMessage("llm_canceled", "llm() was canceled."),
                )
              : llmRefusalCodeOf(cause.message) !== undefined
                ? cause
                : new Error(llmRefusalMessage("llm_failed", cause.message)),
          ),
        )
      return {
        turn: ({ prompt, maxTokens, signal }) =>
          Effect.runPromise(turn({ prompt, maxTokens, signal })),
        ended: () => exited,
        close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
      } satisfies ProcessorLlmSession
    }).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    )
  }).pipe(
    (opening) =>
      startOpenCodeAgainIfItEnds(opening, (message) =>
        Effect.sync(() => ports.log(message)),
      ),
    Effect.provide(openCodeLlmLayer),
    Effect.mapError((cause) =>
      cause instanceof Error && llmRefusalCodeOf(cause.message) !== undefined
        ? cause
        : new Error(llmRefusalMessage("llm_harness_refused", cause.message)),
    ),
    Effect.runPromise,
  )
}

import {
  createPiModelProvider,
  type PiModelProviderAdapter,
} from "#pi/model-provider"
import {
  makeModelRequest,
  ModelReasoningEffortSchema,
} from "@outer/gate/contracts/model"
import type { ProcessorLlmSession } from "@outer/processor"
import type { ExecutorDefinition } from "@outer/processor/executor"
import { llmRefusalMessage } from "@outer/services/model"
import { Effect, Option, Schema } from "effect"

export function nativeProviderId(input: {
  readonly modelId: string
  readonly routeId: string
}): string {
  const suffix = `:${input.modelId}`
  if (!input.routeId.endsWith(suffix)) {
    throw new Error(
      `Pi route "${input.routeId}" does not identify model "${input.modelId}".`,
    )
  }
  const providerId = input.routeId.slice(0, -suffix.length).trim()
  if (!providerId) throw new Error("Pi route does not identify a provider.")
  return providerId
}

function refusal(
  code: Parameters<typeof llmRefusalMessage>[0],
  message: string,
) {
  return new Error(llmRefusalMessage(code, message))
}

type PiLlmInput = Parameters<NonNullable<ExecutorDefinition["llm"]>>[0]

export function openPiLlmSession(
  session: PiLlmInput,
  adapter?: PiModelProviderAdapter,
): Promise<ProcessorLlmSession> {
  const transport = session.ports.model
  if (!transport)
    return Promise.reject(
      refusal(
        "llm_unavailable",
        "Pi needs the host-brokered model transport for this Attempt.",
      ),
    )
  const reasoningEffort =
    session.thinking === null
      ? undefined
      : Schema.decodeUnknownOption(ModelReasoningEffortSchema)(session.thinking)
  if (reasoningEffort !== undefined && Option.isNone(reasoningEffort))
    return Promise.reject(
      refusal(
        "llm_executor_not_allowed",
        `Pi has no thinking level ${session.thinking}.`,
      ),
    )
  const providerId = nativeProviderId({
    modelId: session.model,
    routeId: transport.route.routeId,
  })
  let sequence = 0
  return Promise.resolve({
    turn: ({ prompt, maxTokens, signal }) => {
      sequence += 1
      const runtime = {
        modelTransport: { ...transport },
        credentialRefs: {
          has: (candidate: string) => candidate === providerId,
        },
      }
      const provider = adapter
        ? createPiModelProvider(runtime, adapter)
        : createPiModelProvider(runtime)
      const request = makeModelRequest({
        id: `llm:${sequence}`,
        model: { providerId, modelId: session.model },
        system: session.system,
        prompt,
        tools: [],
        toolChoice: "none",
        cache: { kind: "none" },
        generation: Object.assign(
          { maxOutputTokens: maxTokens },
          reasoningEffort === undefined
            ? {}
            : { reasoningEffort: reasoningEffort.value },
        ),
        ...(session.speed === null
          ? {}
          : { metadata: { serviceTier: session.speed } }),
      })
      if (signal.aborted)
        return Promise.reject(refusal("llm_canceled", "llm() was canceled."))
      return Effect.runPromise(
        provider.complete(request).pipe(
          Effect.map((response) => {
            transport.recordModelUsage({
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
              cacheRead: response.usage.cacheReadTokens,
              cacheWrite: response.usage.cacheWriteTokens,
              totalTokens: response.usage.totalTokens,
            })
            return response.content
              .flatMap((part) => (part.kind === "text" ? [part.text] : []))
              .join("")
              .trim()
          }),
          Effect.mapError((cause) => refusal("llm_failed", cause.message)),
        ),
        { signal },
      ).catch((cause: unknown) => {
        if (signal.aborted) throw refusal("llm_canceled", "llm() was canceled.")
        throw cause
      })
    },
    ended: () => false,
    close: () => Promise.resolve(),
  } satisfies ProcessorLlmSession)
}

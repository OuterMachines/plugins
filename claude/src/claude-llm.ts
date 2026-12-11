import {
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_PERMISSION_MODE,
  claudeCodeDirectories,
  claudeCodeEnvironment,
  claudeCredentialRoute,
  claudeEffort,
  claudeRuntimePackChildEnvironment,
  ensureClaudeCodeDirectories,
} from "#outer-plugin-claude/claude-environment"
import { claudeAssistantModelUsage } from "#outer-plugin-claude/claude-events"
import {
  type ClaudeUuid,
  claudeTurnMessageUuid,
  claudeTurnMessageUuidBase,
} from "#outer-plugin-claude/claude-session"
import {
  CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
  CLAUDE_CODE_RUNTIME_PACK_ID,
} from "#outer-plugin-claude/claude-native-tools"
import type {
  Options,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk/core"
import type {
  ProcessorLlmSession,
  ProcessorModelTransportUsage,
} from "@outer/processor"
import {
  type ExecutorDefinition,
  ExecutorRefusal,
} from "@outer/processor/executor"
import type { ProcessorHarnessSpawnInput } from "@outer/processor/harness-runtime"
import { llmRefusalCodeOf, llmRefusalMessage } from "@outer/services/model"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { Effect, Layer, Option, Schema } from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"

const CLAUDE_DEFAULT_MODEL_ID = "claude-code-default"
const CLEAR_COMMAND = "/clear"
const STDERR_LOG_LIMIT = 2_000

type ClaudeLlmQuery = AsyncIterable<unknown> &
  Pick<Query, "interrupt" | "close">

type ClaudeLlmInput = Parameters<NonNullable<ExecutorDefinition["llm"]>>[0]

type ClaudeLlmDependencies = {
  readonly query: (params: {
    readonly prompt: AsyncIterable<SDKUserMessage>
    readonly options: Options
  }) => ClaudeLlmQuery
  readonly runningAsRoot: () => boolean
}

const ClaudeLlmFrameSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("assistant"),
    parent_tool_use_id: Schema.NullOr(Schema.String),
    message: Schema.Struct({
      id: Schema.String,
      usage: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.String,
    is_error: Schema.optional(Schema.Boolean),
    result: Schema.optional(Schema.String),
    errors: Schema.optional(Schema.Array(Schema.String)),
    local_command: Schema.optional(Schema.String),
    user_message_uuid: Schema.optional(Schema.String),
    user_message_uuids: Schema.optional(Schema.Array(Schema.String)),
  }),
])
const decodeClaudeLlmFrame = Schema.decodeUnknownOption(ClaudeLlmFrameSchema)

const claudeLlmLayer = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  NodeCrypto.layer,
)

type PendingTurn = {
  readonly uuid: string
  readonly resolve: (text: string) => void
  readonly reject: (error: Error) => void
}

function inputQueue() {
  const queued: Array<SDKUserMessage> = []
  let closed = false
  let waiter: (() => void) | undefined
  const wake = () => {
    const resume = waiter
    waiter = undefined
    resume?.()
  }
  return {
    iterable: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queued.shift()
          if (next) {
            yield next
            continue
          }
          if (closed) return
          await new Promise<void>((resolve) => {
            waiter = resolve
          })
        }
      },
    } satisfies AsyncIterable<SDKUserMessage>,
    push(message: SDKUserMessage) {
      queued.push(message)
      wake()
    },
    close() {
      closed = true
      wake()
    },
  }
}

function userMessage(text: string, uuid: ClaudeUuid): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid,
  }
}

function refuse(message: string) {
  return new ExecutorRefusal({
    code: "claude_harness_unavailable",
    message: llmRefusalMessage("llm_executor_not_allowed", message),
  })
}

function claudeLlmOptions(input: {
  readonly session: ClaudeLlmInput
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly placeholderSlots: ProcessorHarnessSpawnInput["placeholderSlots"]
  readonly grantRef: string
  readonly abortController: AbortController
}): Options {
  const { session } = input
  const options: Options = {
    cwd: input.cwd,
    pathToClaudeCodeExecutable: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
    env: {
      ...input.env,
      ...(session.maxTokens === undefined
        ? {}
        : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(session.maxTokens) }),
    },
    abortController: input.abortController,
    spawnClaudeCodeProcess: (spawnOptions) => {
      const spawnInput: ProcessorHarnessSpawnInput = {
        grantRef: input.grantRef,
        args: spawnOptions.args,
        env: claudeRuntimePackChildEnvironment(spawnOptions.env),
        placeholderSlots: input.placeholderSlots,
        signal: spawnOptions.signal,
      }
      return session.ports.runtimePacks.spawn(
        spawnOptions.cwd
          ? { ...spawnInput, cwd: spawnOptions.cwd }
          : spawnInput,
      )
    },
    settingSources: [],
    strictMcpConfig: true,
    tools: [],
    permissionMode: CLAUDE_PERMISSION_MODE,
    persistSession: false,
    maxTurns: 1,
    systemPrompt: session.system,
    stderr: (data) => {
      const line = data.trim()
      if (line) session.log(`claude llm: ${line.slice(0, STDERR_LOG_LIMIT)}`)
    },
  }
  if (session.model !== CLAUDE_DEFAULT_MODEL_ID) options.model = session.model
  const effort =
    session.thinking === null ? undefined : claudeEffort(session.thinking)
  if (effort) options.effort = effort
  return options
}

export function openClaudeLlmSession(
  session: ClaudeLlmInput,
  dependencies: ClaudeLlmDependencies,
): Promise<ProcessorLlmSession> {
  return Effect.gen(function* () {
    if (session.speed !== null)
      return yield* refuse("Claude has no speed setting for llm().")
    if (session.thinking !== null && !claudeEffort(session.thinking))
      return yield* refuse(
        `Claude offers the thinking levels ${CLAUDE_EFFORT_LEVELS.join(", ")}.`,
      )
    const transport = session.ports.model
    const serveHttp = transport?.serveHttp
    if (!transport || !serveHttp)
      return yield* new ExecutorRefusal({
        code: "claude_model_egress_unavailable",
        message: llmRefusalMessage(
          "llm_unavailable",
          "Claude needs the host model endpoint for this Attempt.",
        ),
      })
    const credential = yield* claudeCredentialRoute(session.configuration.route)
    const pack = yield* Effect.tryPromise({
      try: () =>
        session.ports.runtimePacks.resolve({
          packId: CLAUDE_CODE_RUNTIME_PACK_ID,
          entrypoint: CLAUDE_CODE_RUNTIME_PACK_ENTRYPOINT,
        }),
      catch: (cause) =>
        new ExecutorRefusal({
          code: "claude_runtime_pack_unavailable",
          message: `Claude's SDK-shipped runtime is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
    const directories = yield* claudeCodeDirectories(
      session.workspace.processorDir,
    )
    yield* ensureClaudeCodeDirectories(directories)
    const endpoint = yield* Effect.tryPromise({
      try: () =>
        serveHttp({
          adapterId: "anthropic.messages.http",
          routeId: credential.routeId,
        }),
      catch: (cause) =>
        new ExecutorRefusal({
          code: "claude_model_egress_unavailable",
          message: `Claude's model endpoint could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
    const environment = claudeCodeEnvironment({
      directories,
      modelBaseUrl: endpoint.baseUrl,
      credentialSlot: credential.slot,
      runningAsRoot: dependencies.runningAsRoot(),
    })
    const crypto = yield* Crypto.Crypto
    const uuidBase = yield* claudeTurnMessageUuidBase({
      claudeSessionId: "outer-llm",
      turnId: yield* crypto.randomUUIDv4,
    })
    let uuidSequence = 0
    const nextUuid = () => {
      uuidSequence += 1
      return claudeTurnMessageUuid(uuidBase, uuidSequence)
    }
    const abortController = new AbortController()
    const queue = inputQueue()
    const query = yield* Effect.try({
      try: () =>
        dependencies.query({
          prompt: queue.iterable,
          options: claudeLlmOptions({
            session,
            cwd: directories.home,
            env: environment.env,
            placeholderSlots: environment.placeholderSlots,
            grantRef: pack.grantRef,
            abortController,
          }),
        }),
      catch: (cause) =>
        new ExecutorRefusal({
          code: "claude_llm_unavailable",
          message: `Claude's llm() session could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    }).pipe(
      Effect.onError(() =>
        Effect.promise(() => endpoint.close()).pipe(Effect.ignore),
      ),
    )
    let pending: PendingTurn | undefined
    let failure: Error | undefined
    let messageId: string | undefined
    let usage: ProcessorModelTransportUsage | undefined
    let chain: Promise<unknown> = Promise.resolve()
    let interruptSettling: Promise<void> = Promise.resolve()
    let turns = 0
    const settleUsage = () => {
      if (usage) transport.recordModelUsage(usage)
      usage = undefined
      messageId = undefined
    }
    const fail = (error: Error) => {
      failure ??= error
      pending?.reject(error)
      pending = undefined
    }
    const reading = (async () => {
      try {
        for await (const raw of query) {
          const frame = Option.getOrUndefined(decodeClaudeLlmFrame(raw))
          if (!frame) continue
          if (frame.type === "assistant") {
            if (frame.parent_tool_use_id !== null) continue
            if (frame.message.id !== messageId) {
              settleUsage()
              messageId = frame.message.id
              transport.beginModelTurn()
            }
            usage = claudeAssistantModelUsage(frame.message.usage) ?? usage
            continue
          }
          if (frame.local_command !== undefined) continue
          const current = pending
          if (!current) continue
          const uuids = [
            ...(frame.user_message_uuid ? [frame.user_message_uuid] : []),
            ...(frame.user_message_uuids ?? []),
          ]
          if (uuids.length > 0 && !uuids.includes(current.uuid)) continue
          if (uuids.length === 0 && frame.is_error === true) continue
          settleUsage()
          pending = undefined
          const text = frame.result ?? ""
          if (frame.subtype === "success" && frame.is_error !== true)
            current.resolve(text)
          else
            current.reject(
              new Error(
                llmRefusalMessage(
                  "llm_failed",
                  (frame.subtype === "success"
                    ? text.trim()
                    : (frame.errors ?? []).join("\n").trim()) ||
                    `Claude reported ${frame.subtype}.`,
                ),
              ),
            )
        }
        fail(
          new Error(llmRefusalMessage("llm_failed", "Claude's session ended.")),
        )
      } catch (cause) {
        fail(
          new Error(
            llmRefusalMessage(
              "llm_failed",
              `Claude's session failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          ),
        )
      }
    })()
    const runTurn = (input: {
      readonly prompt: string
      readonly signal: AbortSignal
    }) =>
      new Promise<string>((resolve, reject) => {
        if (failure) {
          reject(failure)
          return
        }
        if (input.signal.aborted) {
          reject(
            new Error(llmRefusalMessage("llm_canceled", "llm() was canceled.")),
          )
          return
        }
        const uuid = nextUuid()
        const onAbort = () => {
          if (pending?.uuid !== uuid) return
          pending = undefined
          interruptSettling = query
            .interrupt()
            .catch(() => abortController.abort())
            .then(() => undefined)
          reject(
            new Error(llmRefusalMessage("llm_canceled", "llm() was canceled.")),
          )
        }
        input.signal.addEventListener("abort", onAbort, { once: true })
        pending = {
          uuid,
          resolve: (text) => {
            input.signal.removeEventListener("abort", onAbort)
            resolve(text)
          },
          reject: (error) => {
            input.signal.removeEventListener("abort", onAbort)
            reject(error)
          },
        }
        if (turns > 0) queue.push(userMessage(CLEAR_COMMAND, nextUuid()))
        turns += 1
        queue.push(userMessage(input.prompt, uuid))
      })
    return {
      turn: ({ prompt, signal }) => {
        const result = chain
          .then(() => interruptSettling)
          .then(() => runTurn({ prompt, signal }))
        chain = result.catch(() => undefined)
        return result
      },
      ended: () => failure !== undefined,
      close: async () => {
        queue.close()
        fail(new Error(llmRefusalMessage("llm_canceled", "The Attempt ended.")))
        query.close()
        await reading
        await endpoint.close()
      },
    } satisfies ProcessorLlmSession
  }).pipe(
    Effect.provide(claudeLlmLayer),
    Effect.mapError(
      (cause) =>
        new Error(
          cause instanceof ExecutorRefusal &&
            llmRefusalCodeOf(cause.message) !== undefined
            ? cause.message
            : llmRefusalMessage("llm_harness_refused", cause.message),
        ),
    ),
    Effect.runPromise,
  )
}

import type {
  CursorAnswer,
  CursorAsk,
  CursorHostCommand,
  CursorHostEvent,
} from "#cursor/cursor-host-protocol"
import {
  type CursorFileKit,
  cursorFileTree,
  cursorPlaceTools,
} from "#cursor/cursor-file-tree"
import {
  captureCursorCheckpoint,
  restoreCursorCheckpoint,
} from "#cursor/cursor-checkpoint"
import type {
  AgentOptions,
  ListResult,
  ListRunsOptions,
  LocalAgentRunDocument,
  LocalAgentStore,
  Run,
  SDKAgent,
  SDKUserMessage,
} from "@cursor/sdk"
import { Effect, Schema } from "effect"

type CursorSdkBoundary = {
  readonly createStore: (input: {
    readonly directory: string
    readonly cwd: string
  }) => Promise<LocalAgentStore>
  readonly create: (options: AgentOptions) => Promise<SDKAgent>
  readonly resume: (
    agentId: string,
    options: Partial<AgentOptions>,
  ) => Promise<SDKAgent>
  readonly listRuns: (
    agentId: string,
    options: ListRunsOptions,
  ) => Promise<ListResult<Pick<Run, "id" | "status">>>
  readonly cancelRun: (
    runId: string,
    options: { readonly runtime: "local"; readonly cwd: string },
  ) => Promise<void>
  readonly files: CursorFileKit
}

const CURSOR_OWN_SUMMARY = "Cursor summarized this conversation on its service."

export type CursorRunPlace = {
  readonly turnNumber: number
  readonly runId: string
}

export type CursorTurnMark = {
  readonly turnId: string
  readonly after: CursorRunPlace | null
  readonly run?: string
}

export type CursorTurnMarks = {
  readonly record: (input: {
    readonly directory: string
    readonly mark: CursorTurnMark
  }) => Promise<void>
  readonly find: (input: {
    readonly directory: string
    readonly turnId: string
  }) => Promise<CursorTurnMark | undefined>
}

function runPlaceOrder(left: CursorRunPlace, right: CursorRunPlace) {
  return left.turnNumber !== right.turnNumber
    ? left.turnNumber - right.turnNumber
    : left.runId < right.runId
      ? -1
      : left.runId > right.runId
        ? 1
        : 0
}

function runHoldsItsMessage(run: LocalAgentRunDocument) {
  const latest = run.latestCheckpointRef ?? null
  return (
    run.status === "finished" ||
    (latest !== null &&
      latest.rootBlobId !== run.startCheckpointRef?.rootBlobId)
  )
}

function finishedReplyOf(
  runs: ReadonlyArray<LocalAgentRunDocument>,
  runId: string,
) {
  const newest = runs.reduce<LocalAgentRunDocument | null>(
    (latest, run) =>
      latest === null || runPlaceOrder(run, latest) > 0 ? run : latest,
    null,
  )
  const reply =
    newest?.runId === runId && newest.status === "finished"
      ? newest.result?.trim()
      : ""
  return reply === undefined || reply === "" ? undefined : reply
}

type CursorAgentHost = {
  readonly handle: (command: CursorHostCommand) => Promise<void>
  readonly closed: Promise<void>
}

const TRANSIENT_ERRORS: ReadonlySet<string> = new Set([
  "RateLimitError",
  "NetworkError",
])
const TRANSIENT_RUN_ERROR_CODES: ReadonlySet<string> = new Set([
  "resource_exhausted",
  "unavailable",
  "deadline_exceeded",
  "internal",
  "connection_stalled",
])
const RetryableErrorSchema = Schema.Struct({
  isRetryable: Schema.Literal(true),
})
const STORED_RUN_ERROR = /^\[([A-Za-z][A-Za-z0-9_]{0,63})\] /u

function runErrorCode(error: {
  readonly message: string
  readonly code?: string
}) {
  return error.code ?? STORED_RUN_ERROR.exec(error.message)?.[1]
}

const AGENT_MISSING_ERRORS: ReadonlySet<string> = new Set([
  "AgentNotFoundError",
  "UnknownAgentError",
  "NotFoundError",
])

function errorName(cause: unknown): string {
  return cause instanceof Error ? cause.name : ""
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function activeRunConflict(cause: unknown): boolean {
  return (
    errorName(cause) === "AgentBusyError" ||
    /already has (?:an )?active run/iu.test(errorMessage(cause))
  )
}

function cancellation(cause: unknown): boolean {
  let current: unknown = cause
  const seen = new Set<Error>()
  while (current instanceof Error && !seen.has(current)) {
    if (current.name === "AbortError") return true
    seen.add(current)
    current = current.cause
  }
  return false
}

const ContextLengthErrorSchema = Schema.Union([
  Schema.Struct({
    code: Schema.Literals(["CONVERSATION_TOO_LONG", "MAX_TOKENS"]),
  }),
  Schema.Struct({
    message: Schema.String.check(
      Schema.isPattern(
        /CONVERSATION_TOO_LONG|context_length_exceeded|conversation is too long|maximum context length|context window (?:exceeded|overflow)|exceeds? (?:the )?(?:model'?s? )?context window/iu,
      ),
    ),
  }),
])

function failure(
  cause: unknown,
  resolvingResumedAgent: boolean,
): CursorHostEvent {
  const name = errorName(cause)
  return {
    type: "failed",
    reason:
      name === "AuthenticationError"
        ? "authentication"
        : Schema.is(ContextLengthErrorSchema)(cause)
          ? "context_length_exceeded"
          : activeRunConflict(cause)
            ? "agent_busy"
            : resolvingResumedAgent && name === "AgentNotFoundError"
              ? "agent_missing"
              : TRANSIENT_ERRORS.has(name) ||
                  Schema.is(RetryableErrorSchema)(cause)
                ? "transient"
                : "sdk",
    message: errorMessage(cause),
  }
}

const McpListAnswerSchema = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(Schema.Unknown) }),
})
const decodeMcpListAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(McpListAnswerSchema),
)

async function listMcpTools(
  name: string,
  server: {
    readonly url: string
    readonly headers: Readonly<Record<string, string>>
  },
) {
  const post = (body: Schema.Json) =>
    fetch(server.url, {
      method: "POST",
      headers: {
        ...server.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    })
  const failed = (reason: string) =>
    new Error(
      `Cursor could not reach Outer's tools through the runner's MCP server ${name} (${reason}), so the session does not start without them.`,
    )
  const initialized = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "outer-cursor-host", version: "1" },
    },
  }).catch((cause) => {
    throw failed(errorMessage(cause))
  })
  if (!initialized.ok) throw failed(`HTTP ${initialized.status}`)
  const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  if (!listed.ok) throw failed(`HTTP ${listed.status}`)
  if (decodeMcpListAnswer(await listed.text())._tag === "None")
    throw failed("it did not list its tools")
}

type CursorOpened = {
  readonly store: LocalAgentStore
  readonly storeDirectory: string
  readonly options: AgentOptions
  readonly agentId: string
  readonly cwd: string
  readonly systemPrompt: string
  readonly resume: boolean
}

function withWorkspace(
  opened: CursorOpened,
  workspace: string | undefined,
): CursorOpened {
  const local = opened.options.local
  return workspace === undefined ||
    local === undefined ||
    workspace === local.reportedWorkspacePath
    ? opened
    : {
        ...opened,
        options: {
          ...opened.options,
          local: { ...local, reportedWorkspacePath: workspace },
        },
      }
}

type CursorResolvedAgent = {
  readonly agent: SDKAgent
  readonly resumed: boolean
}

export function makeCursorAgentHost(input: {
  readonly sdk: CursorSdkBoundary
  readonly marks: CursorTurnMarks
  readonly emit: (event: CursorHostEvent) => void
}): CursorAgentHost {
  let opened: CursorOpened | undefined
  let held: (CursorResolvedAgent & { readonly apiKey: string }) | undefined
  let liveRun: Promise<Run | undefined> | undefined
  let unheldPrompt: string | undefined
  let opening: Promise<void> = Promise.resolve()
  let summary = ""
  let openFailure: string | undefined
  let closeHost: () => void = () => undefined
  const closed = new Promise<void>((resolve) => {
    closeHost = resolve
  })
  const asks = new Map<string, (answer: CursorAnswer) => void>()
  let askSequence = 0
  const ask = (asked: CursorAsk) =>
    new Promise<CursorAnswer>((resolve) => {
      askSequence += 1
      const askId = `ask-${askSequence}`
      asks.set(askId, resolve)
      input.emit({ type: "ask", askId, ask: asked })
    })

  const open = async (
    command: Extract<CursorHostCommand, { readonly type: "open" }>,
  ) => {
    for (const [name, server] of Object.entries(command.mcpServers))
      await listMcpTools(name, server).catch((cause) => {
        openFailure = errorMessage(cause)
        throw cause
      })
    const store = await input.sdk.createStore({
      directory: command.storeDirectory,
      cwd: command.cwd,
    })
    if (command.checkpoint !== undefined && command.resume !== true)
      await Effect.runPromise(
        restoreCursorCheckpoint(
          store,
          command.checkpoint,
          command.agentId,
          command.cwd,
        ),
      )
    opened = {
      store,
      storeDirectory: command.storeDirectory,
      agentId: command.agentId,
      cwd: command.cwd,
      systemPrompt: command.systemPrompt.trim(),
      resume: command.resume === true,
      options: {
        agentId: command.agentId,
        model: {
          id: command.model.id,
          ...(command.model.params
            ? { params: command.model.params.map((param) => ({ ...param })) }
            : {}),
        },
        tools: [...command.tools],
        mcpServers: Object.fromEntries(
          Object.entries(command.mcpServers).map(([name, server]) => [
            name,
            {
              type: server.type,
              url: server.url,
              headers: { ...server.headers },
            },
          ]),
        ),
        ...(command.title === undefined ? {} : { name: command.title }),
        local: {
          store,
          cwd: command.cwd,
          settingSources: ["user"],
          sandboxOptions: { enabled: false },
          enableAgentRetries: true,
          fs: cursorFileTree(input.sdk.files, ask),
          reportedWorkspacePath: command.workspace,
          customTools: cursorPlaceTools(ask, {
            tools: command.placeTools,
            placeDescription: command.placeDescription,
          }),
        },
      },
    }
  }

  const agentFor = (configured: CursorOpened, apiKey: string) => {
    const options = { ...configured.options, apiKey }
    return input.sdk.resume(configured.agentId, options).then(
      (agent): CursorResolvedAgent => ({ agent, resumed: true }),
      async (cause): Promise<CursorResolvedAgent> => {
        if (configured.resume || !AGENT_MISSING_ERRORS.has(errorName(cause)))
          throw cause
        return { agent: await input.sdk.create(options), resumed: false }
      },
    )
  }

  const startRun = (
    configured: CursorOpened,
    resolved: CursorResolvedAgent,
    message: string | SDKUserMessage,
  ) => {
    const start = () =>
      resolved.agent.send(message, {
        onDelta: ({ update }) => {
          input.emit({
            type: "update",
            update: JSON.parse(JSON.stringify(update)),
          })
        },
      })
    return start().catch(async (cause) => {
      if (!resolved.resumed || !activeRunConflict(cause)) throw cause
      const local = {
        runtime: "local" as const,
        cwd: configured.cwd,
        store: configured.store,
      }
      const abandoned: Array<string> = []
      let cursor: string | undefined
      do {
        const page = await input.sdk.listRuns(resolved.agent.agentId, {
          ...local,
          ...(cursor === undefined ? {} : { cursor }),
        })
        for (const candidate of page.items)
          if (candidate.status === "running") abandoned.push(candidate.id)
        cursor = page.nextCursor
      } while (cursor !== undefined)
      if (abandoned.length === 0) throw cause
      for (const runId of abandoned) await input.sdk.cancelRun(runId, local)
      return start()
    })
  }

  const runsOf = async (configured: CursorOpened) => {
    const runs: Array<LocalAgentRunDocument> = []
    let cursor: string | undefined
    do {
      const page = await configured.store.runs.list({
        filter: {
          agentIds: [configured.agentId],
          ...(cursor === undefined ? {} : { cursor }),
        },
      })
      runs.push(...page.items)
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return runs
  }

  const markTurn = async (configured: CursorOpened, turnId: string) => {
    const after = (await runsOf(configured)).reduce<CursorRunPlace | null>(
      (newest, run) =>
        newest === null || runPlaceOrder(run, newest) > 0
          ? { turnNumber: run.turnNumber, runId: run.runId }
          : newest,
      null,
    )
    await input.marks.record({
      directory: configured.storeDirectory,
      mark: { turnId, after },
    })
    return after
  }

  const storeTurn = async (configured: CursorOpened, turnId: string) => {
    const mark = await input.marks.find({
      directory: configured.storeDirectory,
      turnId,
    })
    if (mark === undefined) return { held: false, reply: undefined }
    const after = mark.after ?? null
    const runs = await runsOf(configured)
    return {
      held: runs.some(
        (run) =>
          runHoldsItsMessage(run) &&
          (after === null || runPlaceOrder(run, after) > 0),
      ),
      reply:
        mark.run === undefined ? undefined : finishedReplyOf(runs, mark.run),
    }
  }

  const storeHolds = async (configured: CursorOpened, turnId: string) =>
    (await storeTurn(configured, turnId)).held

  const holds = async (turnId: string) => {
    await opening
    const configured = opened
    if (!configured)
      throw new Error(
        openFailure ?? "Cursor was asked about a turn before it opened.",
      )
    const { held, reply } = await storeTurn(configured, turnId)
    input.emit({
      type: "holds",
      turnId,
      held,
      ...(reply === undefined ? {} : { reply }),
    })
  }

  const cancelRun = (run: Run) =>
    run.cancel().catch((cause) => {
      if (!cancellation(cause)) throw cause
    })

  const send = async (
    command: Extract<CursorHostCommand, { readonly type: "send" }>,
  ) => {
    await opening
    const first = opened
    if (!first)
      throw new Error(openFailure ?? "Cursor was sent a turn before it opened.")
    const configured = withWorkspace(first, command.workspace)
    if (configured !== first) {
      opened = configured
      held?.agent.close()
      held = undefined
    }
    let started: (run: Run | undefined) => void = () => undefined
    liveRun = new Promise((resolve) => {
      started = resolve
    })
    summary = ""
    try {
      const after = await markTurn(configured, command.turnId)
      if (held?.apiKey !== command.apiKey) {
        held?.agent.close()
        held = undefined
        held = {
          ...(await agentFor(configured, command.apiKey)),
          apiKey: command.apiKey,
        }
      }
      const compressing = command.text.trim() === "/compress"
      const unheld = unheldPrompt ?? configured.systemPrompt
      const text = compressing
        ? "/compress"
        : unheld
          ? `${unheld}\n\n${command.text}`
          : command.text
      const run = compressing
        ? await held.agent.summarize()
        : await startRun(
            configured,
            held,
            command.images === undefined
              ? text
              : { text, images: [...command.images] },
          )
      if (!compressing) {
        unheldPrompt = text
        await input.marks.record({
          directory: configured.storeDirectory,
          mark: { turnId: command.turnId, after, run: run.id },
        })
      }
      held = { ...held, resumed: true }
      started(run)
      const summaryEvents = async () => {
        for await (const message of run.stream())
          if (
            message.type === "summary" &&
            message.agent_id === configured.agentId &&
            message.status === "completed"
          )
            summary = CURSOR_OWN_SUMMARY
      }
      const [result] = await Promise.all([run.wait(), summaryEvents()])
      if (
        !compressing &&
        (result.status === "finished" ||
          (await storeHolds(configured, command.turnId).catch(() => false)))
      )
        unheldPrompt = ""
      if (compressing) summary = result.result ?? ""
      const ended: Extract<CursorHostEvent, { readonly type: "run-ended" }> = {
        type: "run-ended",
        status: result.status,
      }
      if (result.result !== undefined)
        Object.assign(ended, { result: result.result })
      const error = result.error
      if (error !== undefined) {
        Object.assign(ended, { error: error.message })
        if (Schema.is(ContextLengthErrorSchema)(error))
          Object.assign(ended, { contextLengthExceeded: true })
        const code = runErrorCode(error)
        if (code !== undefined && TRANSIENT_RUN_ERROR_CODES.has(code))
          Object.assign(ended, { providerTransient: true })
      }
      if (result.status === "finished" && summary !== "") {
        const checkpoint = await Effect.runPromise(
          captureCursorCheckpoint(configured.store, configured.agentId),
        )
        input.emit({ type: "checkpoint", summary, checkpoint })
        summary = ""
      }
      input.emit(ended)
    } finally {
      summary = ""
      started(undefined)
      liveRun = undefined
    }
  }

  const steer = async (steerId: string, text: string) => {
    const run = await liveRun
    const outcome =
      run?.steer === undefined
        ? "revert_to_followup"
        : await run.steer(text).catch(() => "revert_to_followup" as const)
    input.emit({
      type: "steered",
      steerId,
      outcome: outcome === "complete_delivered" ? "taken" : "refused",
    })
  }

  const cancel = async () => {
    const run = await liveRun
    if (run) await cancelRun(run)
  }

  const close = () => {
    held?.agent.close()
    closeHost()
  }

  const handle = (command: CursorHostCommand): Promise<void> => {
    const guarded = (task: () => Promise<void>) =>
      task().catch((cause) => {
        input.emit(
          failure(cause, opened?.resume === true && held === undefined),
        )
      })
    switch (command.type) {
      case "open":
        opening = guarded(() => open(command))
        return opening
      case "send":
        void guarded(() => send(command))
        return Promise.resolve()
      case "steer":
        void guarded(() => steer(command.steerId, command.text))
        return Promise.resolve()
      case "holds":
        return holds(command.turnId).catch((cause) => {
          input.emit({
            type: "holds",
            turnId: command.turnId,
            held: false,
            unknown: errorMessage(cause),
          })
        })
      case "answer":
        asks.get(command.askId)?.(command.answer)
        asks.delete(command.askId)
        return Promise.resolve()
      case "cancel":
        return guarded(cancel)
      case "close":
        close()
        return Promise.resolve()
    }
    return command satisfies never
  }

  return { handle, closed }
}

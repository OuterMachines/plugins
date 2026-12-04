import type { HarnessApproval } from "@outer/gate/contracts/space-place-permission"
import { cursorModelEndpointAdapter } from "#cursor/model-endpoint"
import { OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER } from "@outer/processor/model-transport"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { spawn } from "@outer/process-environment/native"
import {
  type ChildExit,
  childExitOf,
  describeChildExit,
} from "@outer/process-environment/process-group"
import { fileURLToPath } from "node:url"
import {
  CURSOR_AGENT_HOST_ENVIRONMENT,
  CURSOR_SDK_MODULE_ENVIRONMENT,
  cursorAgentHostModuleUrl,
} from "#cursor/cursor-agent-host-main"
import {
  CURSOR_HARNESS_ID,
  CURSOR_PROCESSOR_ID,
  CURSOR_RIPGREP_ENTRYPOINT,
  CURSOR_RUNTIME_PACK_ID,
  CURSOR_SDK_ENTRYPOINT,
  CURSOR_SDK_PACK_ID,
  CURSOR_SDK_VERSION,
} from "#cursor/cursor-harness"
import {
  type CursorPlaces,
  type CursorToolCalls,
  makeCursorPlaces,
  makeCursorToolCalls,
} from "#cursor/cursor-places"
import {
  CURSOR_PLACE_DESCRIPTION,
  CURSOR_PLACE_TOOL_NAMES,
  CURSOR_PLACES_MOUNT,
  CURSOR_SEARCH_TOOL,
  CURSOR_SHELL_TOOL,
} from "#cursor/cursor-file-tree"
import {
  type CursorHostCommand,
  type CursorHostEvent,
  decodeCursorHostEvent,
  encodeCursorHostCommand,
} from "#cursor/cursor-host-protocol"
import {
  type CursorTranscriptProjector,
  makeCursorTranscriptProjector,
} from "#cursor/cursor-transcript"
import { cursorSdkModelSelection } from "#cursor/model-selection"
import type {
  ProcessorMessageFile,
  ProcessorRunResult,
  ProcessorStreamEvent,
} from "@outer/processor"
import {
  Executor,
  EXECUTOR_HOST_LOST,
  type ExecutorConfiguration,
  type ExecutorPorts,
  ExecutorRefusal,
  type ExecutorTurnInput,
  hostedPlaceDescription,
  OUTER_MCP_SERVER_NAME,
} from "@outer/processor/executor"
import {
  harnessHostEnvironment,
  refuseRealHarnessHome,
} from "@outer/services/execution-host"
import { canonicalJsonBytes } from "@outer/utils/canonical-json"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { Cause, Effect, Exit, Layer, Option, Scope } from "effect"
import * as Crypto from "@outer/utils/crypto"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import * as Base64 from "effect/encoding/Base64"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"

const HOLDS_TURN_WAIT_MS = 30_000
const FAILURE_SUMMARY_LIMIT = 500
const CREDENTIAL_TEXT_PATTERN = /(?:key|crsr)_[A-Za-z0-9_-]{8,}|Bearer\s+\S+/gu
const OWNER_ENVIRONMENT_NAMES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "SHELL",
  "TZ",
  "SSH_AUTH_SOCK",
] as const
const ATTEMPT_API_ENVIRONMENT_NAMES = [
  "OUTER_API_CLIENT",
  "OUTER_API_PROCESS_CONTEXT",
  "OUTER_CLIENT_CONFIG",
] as const
const HOST_INHERITED_ENVIRONMENT_NAMES = [
  ...OWNER_ENVIRONMENT_NAMES,
  ...ATTEMPT_API_ENVIRONMENT_NAMES,
] as const

export const CURSOR_REFUSALS = {
  cursor_model_egress_unavailable:
    "Cursor requires the authorized model endpoint for this Attempt.",
  cursor_account_missing:
    "Cursor has no connected account for this Attempt; connect a Cursor API key, then try again.",
  cursor_credential_rejected:
    "Cursor did not accept the selected account's key; connect a new Cursor API key, then try again.",
  cursor_folder_unavailable:
    "Cursor cannot start because this Attempt's folder is not there.",
  cursor_sign_in_expired:
    "Your Cursor sign-in has expired; sign in to Cursor again, then try again.",
  cursor_runtime_pack_unavailable:
    "Cursor's pinned SDK is not ready on this computer yet.",
  cursor_outer_tools_unavailable:
    "Cursor could not reach Outer's tools through the runner's MCP server, so the session does not start without them.",
} as const

function refusal(code: keyof typeof CURSOR_REFUSALS) {
  return new ExecutorRefusal({ code, message: CURSOR_REFUSALS[code] })
}

type CursorHostExit = {
  readonly exit: ChildExit
  readonly stderr: string
}

type CursorHostConnection = {
  readonly ready: Promise<void>
  readonly send: (command: CursorHostCommand) => void
  readonly onEvent: (listener: (event: CursorHostEvent) => void) => void
  readonly exited: Promise<CursorHostExit>
  readonly kill: () => void
}

export type CursorExecutorDependencies = {
  readonly launchHost: (input: {
    readonly env: Readonly<Record<string, string>>
    readonly cwd: string
  }) => CursorHostConnection
  readonly hostEnvironment: Effect.Effect<
    Readonly<Record<string, string | undefined>>
  >
}

function launchCursorAgentHost(input: {
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
}): CursorHostConnection {
  const child = spawn(
    process.execPath,
    [fileURLToPath(cursorAgentHostModuleUrl)],
    {
      cwd: input.cwd,
      env: Effect.runSync(
        makeExplicitProcessEnvironment({
          purpose: "Cursor's agent host",
          environment: input.env,
        }),
      ),
      stdio: ["pipe", "pipe", "pipe"],
    },
  )
  let stopRequested = false
  let listener: (event: CursorHostEvent) => void = () => undefined
  const decoder = new TextDecoder()
  let buffered = ""
  let stderr = ""
  let signalReady: () => void = () => undefined
  const ready = new Promise<void>((resolve) => {
    signalReady = resolve
  })
  child.stdout.on("data", (chunk: Uint8Array) => {
    buffered += decoder.decode(chunk, { stream: true })
    let newline = buffered.indexOf("\n")
    while (newline >= 0) {
      const line = buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf("\n")
      const event = decodeCursorHostEvent(line)
      if (Option.isSome(event) && event.value.type === "ready") signalReady()
      if (Option.isSome(event)) listener(event.value)
    }
  })
  child.stderr.on("data", (chunk: Uint8Array) => {
    stderr = `${stderr}${new TextDecoder().decode(chunk)}`.slice(-4_000)
  })
  child.stdin.on("error", () => undefined)
  const exited = new Promise<CursorHostExit>((resolve) => {
    child.once("error", (error) =>
      resolve({
        exit: { kind: "lost", signal: null },
        stderr: `${stderr}${error.message}`,
      }),
    )
    child.once("close", (code, signal) =>
      resolve({ exit: childExitOf({ code, signal, stopRequested }), stderr }),
    )
  })
  return {
    ready,
    send: (command) => {
      if (!child.stdin.writable) return
      child.stdin.write(`${encodeCursorHostCommand(command)}\n`)
    },
    onEvent: (next) => {
      listener = next
    },
    exited,
    kill: () => {
      stopRequested = true
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL")
    },
  }
}

const defaultDependencies: CursorExecutorDependencies = {
  launchHost: launchCursorAgentHost,
  hostEnvironment: harnessHostEnvironment(HOST_INHERITED_ENVIRONMENT_NAMES),
}

const cursorExecutorLayer = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  NodeCrypto.layer,
)

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function cursorFailureSummary(message: string): string {
  const redacted = message.replace(CREDENTIAL_TEXT_PATTERN, "[redacted]").trim()
  return redacted.length > FAILURE_SUMMARY_LIMIT
    ? `${redacted.slice(0, FAILURE_SUMMARY_LIMIT)}…`
    : redacted
}

function cursorAgentIdForSession(sessionId: string) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto
    const digest = yield* crypto.digest(
      "SHA-256",
      canonicalJsonBytes({ schemaVersion: "outer.cursor-agent.v1", sessionId }),
    )
    return `outer-${Hex.encode(digest.subarray(0, 16))}`
  })
}

type CursorDirectories = {
  readonly home: string
  readonly data: string
  readonly state: string
}

const CURSOR_TREE_REFUSED_TOOLS: ReadonlySet<string> = new Set(["shell"])
const CURSOR_UNASKED_WEB_TOOLS: ReadonlySet<string> = new Set([
  "webSearch",
  "webFetch",
])

function cursorSdkTools(
  nativeTools: ReadonlyArray<string>,
  approval: HarnessApproval,
) {
  return [
    ...nativeTools.filter(
      (tool) =>
        !CURSOR_TREE_REFUSED_TOOLS.has(tool) &&
        (approval.choice === "full_access" ||
          !CURSOR_UNASKED_WEB_TOOLS.has(tool)),
    ),
    "mcp",
  ]
}

function cursorDirectories(processorDir: string) {
  return Effect.gen(function* () {
    const path = yield* Path
    const home = path.join(path.resolve(processorDir), "home")
    return {
      home,
      data: path.join(home, ".cursor"),
      state: path.join(path.resolve(processorDir), "cursor-state"),
    } satisfies CursorDirectories
  })
}

function cursorPlacesInstruction(defaultPlace: string | undefined) {
  if (defaultPlace === undefined)
    return `How you reach files and places: this Task's place runs no command and holds no files, so your file tools and ${CURSOR_SHELL_TOOL} have nowhere to act.`
  return `How you reach files and places: your file tools work on a tree. Its root / is the disk of ${defaultPlace}, this Task's place in use, and your workspace is this Task's folder there, which your shell starts in. Every place attached to this Space is also there as ${CURSOR_PLACES_MOUNT}/<place id>/, that place's whole disk below it, so ${CURSOR_PLACES_MOUNT}/<id>/<path> is <path> in that place; the places tool lists the ids. You have no Shell or terminal tool of your own: run every command with ${CURSOR_SHELL_TOOL}, and name place to run it in another place, where it starts in this Task's folder there (pwd prints it). Grep reads a place's files one by one across the link, so search files under ${CURSOR_PLACES_MOUNT}/ with ${CURSOR_SEARCH_TOOL}, which runs ripgrep where they are.`
}

function cursorHostEnvironment(input: {
  readonly hostEnvironment: Readonly<Record<string, string | undefined>>
  readonly directories: CursorDirectories
  readonly ripgrepPath: string
  readonly treeSitterVendorDir: string
  readonly sdkModulePath: string
}) {
  const inherited = HOST_INHERITED_ENVIRONMENT_NAMES.flatMap((name) => {
    const value = input.hostEnvironment[name]
    return value === undefined || value === "" ? [] : [[name, value] as const]
  })
  return {
    ...Object.fromEntries(inherited),
    HOME: input.directories.home,
    CURSOR_DATA_DIR: input.directories.data,
    CURSOR_RIPGREP_PATH: input.ripgrepPath,
    CURSOR_TREE_SITTER_VENDOR_DIR: input.treeSitterVendorDir,
    [CURSOR_SDK_MODULE_ENVIRONMENT]: input.sdkModulePath,
    NO_OPEN_BROWSER: "1",
    BUN_BE_BUN: "1",
    [CURSOR_AGENT_HOST_ENVIRONMENT]: "1",
  }
}

function folderReady(folder: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const info = yield* fileSystem.stat(folder).pipe(Effect.option)
    return Option.exists(info, (stat) => stat.type === "Directory")
  })
}

type CursorTurnOutcome =
  | Extract<CursorHostEvent, { readonly type: "run-ended" | "failed" }>
  | { readonly type: "exited"; readonly exit: CursorHostExit }

type CursorLiveTurn = {
  readonly emit: (event: ProcessorStreamEvent) => void
  readonly projector: CursorTranscriptProjector
  readonly steers: Map<string, (taken: boolean) => void>
  readonly finish: (outcome: CursorTurnOutcome) => void
  canceled: boolean
}

type CursorHoldsAnswer = Extract<CursorHostEvent, { readonly type: "holds" }>

type CursorSession = {
  readonly ports: ExecutorPorts
  readonly primaryDir: string
  readonly connection: CursorHostConnection
  readonly places: CursorPlaces
  readonly calls: CursorToolCalls
  readonly scope: Scope.Closeable
  stopTools: AbortController
  readonly asked: Map<string, (answer: CursorHoldsAnswer) => void>
  live: CursorLiveTurn | undefined
  steerSequence: number
  approval: HarnessApproval
}

const metadata = {
  adapterId: CURSOR_HARNESS_ID,
  harnessId: CURSOR_HARNESS_ID,
  harnessVersion: CURSOR_SDK_VERSION,
}

function refusedTurn(refused: ExecutorRefusal): ProcessorRunResult {
  return Executor.settle.failed(refused.message, {
    metadata: {
      ...metadata,
      refusal: { code: refused.code, message: refused.message },
    },
  })
}

function locatePack(
  ports: ExecutorPorts,
  request: { readonly packId: string; readonly entrypoint: string },
) {
  return Effect.gen(function* () {
    const pack = yield* Effect.tryPromise({
      try: () => ports.runtimePacks.resolve(request),
      catch: () => refusal("cursor_runtime_pack_unavailable"),
    })
    const located = yield* Effect.tryPromise({
      try: async () => ports.runtimePacks.locate?.({ grantRef: pack.grantRef }),
      catch: () => refusal("cursor_runtime_pack_unavailable"),
    })
    if (!located) return yield* refusal("cursor_runtime_pack_unavailable")
    return located.path
  })
}

function routeCursorEvent(session: CursorSession) {
  return (event: CursorHostEvent) => {
    if (event.type === "holds") {
      session.asked.get(event.turnId)?.(event)
      session.asked.delete(event.turnId)
      return
    }
    if (event.type === "ask") {
      void session.places
        .answer(event.ask, session.stopTools.signal)
        .then((answer) =>
          session.connection.send({
            type: "answer",
            askId: event.askId,
            answer,
          }),
        )
      return
    }
    const live = session.live
    if (live === undefined) return
    switch (event.type) {
      case "update":
        session.calls.observe(event.update)
        live.projector.handle(event.update)
        return
      case "steered":
        live.steers.get(event.steerId)?.(event.outcome === "taken")
        live.steers.delete(event.steerId)
        return
      case "run-ended":
      case "failed":
        return live.finish(event)
      case "ready":
        return
      case "checkpoint":
        live.emit({
          type: "executor.compacted",
          harness: CURSOR_PROCESSOR_ID,
          summary: event.summary,
          firstKeptEntryId: null,
          retainedContext: "",
          checkpoint: event.checkpoint,
        })
        return
    }
  }
}

function openCursorSession(
  configuration: ExecutorConfiguration,
  ports: ExecutorPorts,
  dependencies: CursorExecutorDependencies,
  resume: boolean,
) {
  return Effect.gen(function* () {
    const serveHttp = ports.model?.serveHttp
    if (serveHttp === undefined)
      return yield* refusal("cursor_model_egress_unavailable")
    const folder = configuration.workspace.primaryDir
    if (!(yield* folderReady(folder)))
      return yield* refusal("cursor_folder_unavailable")
    const sdkPath = yield* locatePack(ports, {
      packId: CURSOR_SDK_PACK_ID,
      entrypoint: CURSOR_SDK_ENTRYPOINT,
    })
    const ripgrepPath = yield* locatePack(ports, {
      packId: CURSOR_RUNTIME_PACK_ID,
      entrypoint: CURSOR_RIPGREP_ENTRYPOINT,
    })
    const model = yield* cursorSdkModelSelection(
      Executor.modelOf(configuration).id,
    )
    const agentId = yield* cursorAgentIdForSession(configuration.sessionId)
    const path = yield* Path
    const directories = yield* cursorDirectories(
      configuration.workspace.processorDir,
    )
    const env = cursorHostEnvironment({
      hostEnvironment: {
        ...(yield* dependencies.hostEnvironment),
        ...configuration.attemptApiEnvironment,
      },
      directories,
      ripgrepPath,
      treeSitterVendorDir: path.join(
        path.dirname(path.dirname(ripgrepPath)),
        "vendor",
      ),
      sdkModulePath: sdkPath,
    })
    yield* refuseRealHarnessHome({ environment: env, homeRequired: true })
    const fileSystem = yield* FileSystem
    yield* fileSystem
      .makeDirectory(directories.state, { recursive: true })
      .pipe(Effect.mapError(() => refusal("cursor_folder_unavailable")))
    const outerServer =
      configuration.tools.length === 0
        ? undefined
        : yield* Effect.tryPromise({
            try: () => ports.outerMcp.serveHttp(),
            catch: () => refusal("cursor_outer_tools_unavailable"),
          })
    const scope = yield* Scope.make()
    const connection = yield* Effect.gen(function* () {
      const modelEndpoint = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            serveHttp({
              adapterId: cursorModelEndpointAdapter.id,
              routeId: ports.model?.route.routeId,
            }),
          catch: () => refusal("cursor_model_egress_unavailable"),
        }),
        (endpoint) =>
          Effect.tryPromise(() => endpoint.close()).pipe(Effect.ignore),
      )
      const connection = yield* Effect.acquireRelease(
        Effect.sync(() =>
          dependencies.launchHost({
            env: { ...env, CURSOR_BACKEND_URL: modelEndpoint.baseUrl },
            cwd: directories.state,
          }),
        ),
        (active) =>
          Effect.promise(async () => {
            active.send({ type: "close" })
            await Promise.race([
              active.exited,
              new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
            ])
            active.kill()
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Cursor's host did not close.", { cause }),
            ),
          ),
      )
      yield* Effect.tryPromise({
        try: () =>
          Promise.race([
            connection.ready,
            connection.exited.then((exit) => {
              throw new Error(
                `Cursor stopped before its SDK was ready: ${exit.stderr}`,
              )
            }),
          ]),
        catch: (cause) => new Error(cursorFailureSummary(errorMessage(cause))),
      }).pipe(Effect.timeout("15 seconds"))
      return connection
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
    const open: Extract<CursorHostCommand, { readonly type: "open" }> = {
      type: "open",
      cwd: directories.state,
      workspace: folder,
      agentId,
      ...(configuration.title === undefined
        ? {}
        : { title: configuration.title }),
      storeDirectory: (yield* Path).join(
        configuration.workspace.processorDir,
        "cursor-store",
      ),
      model,
      tools: cursorSdkTools(configuration.nativeTools, configuration.approval),
      placeTools: configuration.nativeTools.filter((tool) =>
        CURSOR_PLACE_TOOL_NAMES.includes(tool),
      ),
      placeDescription: hostedPlaceDescription(
        CURSOR_PLACE_DESCRIPTION,
        configuration.hostingPlaces,
      ),
      mcpServers:
        outerServer === undefined
          ? {}
          : {
              [OUTER_MCP_SERVER_NAME]: {
                type: "http",
                url: outerServer.url,
                headers: { ...outerServer.headers },
              },
            },
      systemPrompt: [
        configuration.systemPrompt.trim(),
        cursorPlacesInstruction(ports.places?.defaultPlace),
      ]
        .filter((part) => part.length > 0)
        .join("\n\n"),
    }
    if (configuration.checkpoint !== undefined)
      Object.assign(open, { checkpoint: configuration.checkpoint })
    if (resume) Object.assign(open, { resume: true })
    connection.send(open)
    const calls = makeCursorToolCalls()
    const session: CursorSession = {
      ports,
      primaryDir: folder,
      connection,
      places: makeCursorPlaces({ ports, calls }),
      calls,
      scope,
      stopTools: new AbortController(),
      asked: new Map(),
      live: undefined,
      steerSequence: 0,
      approval: configuration.approval,
    }
    connection.onEvent(routeCursorEvent(session))
    return session
  })
}

function startLiveTurn(
  session: CursorSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  const model = session.ports.model
  let finish: (outcome: CursorTurnOutcome) => void = () => undefined
  const finished = new Promise<CursorTurnOutcome>((resolve) => {
    finish = resolve
  })
  const live: CursorLiveTurn = {
    emit,
    projector: makeCursorTranscriptProjector({
      emitter: Executor.turn.programmaticEmitter.create({
        state: Executor.turn.streamState.create({
          turnID: input.turnId,
          existingMessages: input.history ?? [],
          prompt: input.text,
          promptParts: input.parts,
          transcriptPromptParts: input.transcript.promptParts,
          threadPrompt: input.transcript.threadPrompt,
          toolDescriptors: input.transcript.toolDescriptors,
        }),
        emitStreamEvent: emit,
      }),
      onModelTurn: () => {
        model?.beginModelTurn()
      },
      onUsage: (usage) => model?.recordModelUsage(usage),
    }),
    steers: new Map(),
    finish,
    canceled: false,
  }
  session.stopTools = new AbortController()
  session.live = live
  return {
    live,
    outcome: Promise.race([
      finished,
      session.connection.exited.then(
        (exit): CursorTurnOutcome => ({ type: "exited", exit }),
      ),
    ]),
  }
}

function endLiveTurn(session: CursorSession, live: CursorLiveTurn) {
  session.live = undefined
  for (const resolve of live.steers.values()) resolve(false)
  live.steers.clear()
  live.projector.finish()
}

function settleCursorTurn(
  live: CursorLiveTurn,
  outcome: CursorTurnOutcome,
): ProcessorRunResult | ExecutorRefusal {
  if (outcome.type === "exited")
    return new ExecutorRefusal({
      code: EXECUTOR_HOST_LOST,
      message: `Cursor's agent host ${describeChildExit(outcome.exit.exit)}, so the session resumes in a new one: ${cursorFailureSummary(outcome.exit.stderr)}`,
    })
  if (outcome.type === "failed" && outcome.reason === "authentication")
    return refusedTurn(refusal("cursor_credential_rejected"))
  if (outcome.type === "failed" && outcome.reason === "agent_missing")
    return Executor.cannotResume(
      "Cursor's agent for this session is gone, so it cannot pick up where it left off.",
    )
  if (live.canceled)
    return Executor.settle.canceled("Cursor turn canceled.", { metadata })
  if (
    outcome.type === "failed"
      ? outcome.reason === "context_length_exceeded"
      : outcome.contextLengthExceeded === true
  )
    return new ExecutorRefusal({
      code: "context_length_exceeded",
      message: cursorFailureSummary(
        outcome.type === "failed" ? outcome.message : (outcome.error ?? ""),
      ),
    })
  if (outcome.type === "failed")
    return (
      outcome.reason === "transient"
        ? Executor.settle.failedTransiently
        : Executor.settle.failed
    )(`Cursor turn failed: ${cursorFailureSummary(outcome.message)}`, {
      metadata,
    })
  if (outcome.status !== "finished")
    return (
      outcome.status === "error" && outcome.providerTransient === true
        ? Executor.settle.failedTransiently
        : Executor.settle.failed
    )(
      `Cursor turn ${outcome.status === "cancelled" ? "was cancelled" : "failed"}: ${cursorFailureSummary(outcome.error ?? "no reason given")}`,
      { metadata },
    )
  const body =
    outcome.result?.trim() ||
    live.projector.text().trim() ||
    "Cursor completed without assistant text."
  return Executor.settle.succeeded(body, { body, metadata })
}

const CURSOR_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
])
const CURSOR_IMAGE_MAXIMUM_BYTES = 5 * 1024 * 1024

function cursorMessageImages(
  files: ReadonlyArray<ProcessorMessageFile>,
  session: Pick<CursorSession, "primaryDir" | "ports">,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const images: Array<{ readonly data: string; readonly mimeType: string }> =
      []
    for (const file of files) {
      if (!CURSOR_IMAGE_MEDIA_TYPES.has(file.mediaType)) continue
      const located = path.resolve(session.primaryDir, file.path)
      const info = yield* fileSystem.stat(located).pipe(Effect.option)
      if (
        Option.isSome(info) &&
        Number(info.value.size) > CURSOR_IMAGE_MAXIMUM_BYTES
      ) {
        session.ports.log(
          `Cursor was only told the path of ${file.path}: it is larger than an image Cursor takes.`,
        )
        continue
      }
      const bytes = yield* fileSystem.readFile(located).pipe(Effect.option)
      if (Option.isNone(bytes)) {
        session.ports.log(
          `Cursor was not given ${file.path}: it is not in the folder.`,
        )
        continue
      }
      if (bytes.value.byteLength > CURSOR_IMAGE_MAXIMUM_BYTES) {
        session.ports.log(
          `Cursor was only told the path of ${file.path}: it is larger than an image Cursor takes.`,
        )
        continue
      }
      images.push({
        data: Base64.encode(bytes.value),
        mimeType: file.mediaType,
      })
    }
    return images
  })
}

function runCursorTurn(
  session: CursorSession,
  input: ExecutorTurnInput,
  emit: (event: ProcessorStreamEvent) => void,
) {
  return Effect.gen(function* () {
    session.approval = input.approval
    if (session.live !== undefined)
      return yield* new ExecutorRefusal({
        code: "cursor_agent_busy",
        message: "Cursor already has an active turn.",
      })
    const images = yield* cursorMessageImages(input.files ?? [], session)
    const { live, outcome } = startLiveTurn(session, input, emit)
    const workspace = yield* session.places.workspace
    const send: Extract<CursorHostCommand, { readonly type: "send" }> = {
      type: "send",
      turnId: input.turnId,
      text: input.text,
      apiKey: OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
    }
    if (images.length > 0) Object.assign(send, { images })
    if (workspace !== undefined) Object.assign(send, { workspace })
    session.connection.send(send)
    const ended = yield* Effect.promise(() => outcome).pipe(
      Effect.ensuring(Effect.sync(() => endLiveTurn(session, live))),
    )
    const settled = settleCursorTurn(live, ended)
    if (settled instanceof ExecutorRefusal) return yield* settled
    return settled
  }).pipe(
    Effect.catchCause((cause) => {
      const failure = Cause.squash(cause)
      return failure instanceof ExecutorRefusal
        ? Effect.fail(failure)
        : Effect.succeed(
            Executor.settle.failed(
              `Cursor turn failed: ${cursorFailureSummary(errorMessage(failure))}`,
              { metadata },
            ),
          )
    }),
  )
}

async function cursorSessionHoldsTurn(session: CursorSession, turnId: string) {
  return (await askCursorStore(session, turnId)).held
}

async function cursorSessionFinishedTurn(
  session: CursorSession,
  turnId: string,
) {
  return (await askCursorStore(session, turnId)).reply
}

function askCursorStore(session: CursorSession, turnId: string) {
  return new Promise<CursorHoldsAnswer>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.asked.delete(turnId)
      reject(
        new Error(
          "Cursor's agent host did not say in time whether its store holds the turn.",
        ),
      )
    }, HOLDS_TURN_WAIT_MS)
    session.asked.set(turnId, (answer) => {
      clearTimeout(timer)
      if (answer.unknown === undefined) resolve(answer)
      else reject(new Error(answer.unknown))
    })
    void session.connection.exited.then(() => {
      if (!session.asked.has(turnId)) return
      clearTimeout(timer)
      session.asked.delete(turnId)
      reject(
        new Error(
          "Cursor's agent host ended before it said whether its store holds the turn.",
        ),
      )
    })
    session.connection.send({ type: "holds", turnId })
  })
}

function compactCursorSession(session: CursorSession) {
  return Effect.gen(function* () {
    let head:
      | Extract<ProcessorStreamEvent, { readonly type: "executor.compacted" }>
      | undefined
    const result = yield* runCursorTurn(
      session,
      {
        turnId: "cursor:compaction",
        text: "/compress",
        approval: session.approval,
        transcript: { toolDescriptors: [] },
      },
      (event) => {
        if (event.type === "executor.compacted") head = event
      },
    ).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => session.connection.send({ type: "cancel" })),
      ),
      Effect.timeout("120 seconds"),
    )
    if (result.settlement.terminalOutcome !== "succeeded")
      return yield* new ExecutorRefusal({
        code: "cursor_compaction_failed",
        message: cursorFailureSummary(result.summary),
      })
    if (head === undefined || head.checkpoint === undefined)
      return yield* new ExecutorRefusal({
        code: "cursor_compaction_missing",
        message: "Cursor completed compaction without a recovery checkpoint.",
      })
    return {
      summary: head.summary,
      firstKeptEntryId: head.firstKeptEntryId,
      retainedContext: head.retainedContext,
      checkpoint: head.checkpoint,
    }
  })
}

export function makeCursorExecutor(
  dependencies: CursorExecutorDependencies = defaultDependencies,
) {
  const start =
    (resume: boolean) =>
    (configuration: ExecutorConfiguration, ports: ExecutorPorts) =>
      Effect.runPromise(
        openCursorSession(configuration, ports, dependencies, resume).pipe(
          Effect.provide(cursorExecutorLayer),
        ),
      )
  return Executor.make<CursorSession>({
    id: CURSOR_PROCESSOR_ID,
    modelEndpointAdapters: [cursorModelEndpointAdapter],
    name: "Cursor",
    description: "Runs Cursor's agent through the Cursor SDK.",
    version: CURSOR_SDK_VERSION,
    promptReaches: "each_open",
    open: start(false),
    resume: start(true),
    holdsTurn: cursorSessionHoldsTurn,
    finishedTurn: cursorSessionFinishedTurn,
    compact: (session) =>
      Effect.runPromise(
        compactCursorSession(session).pipe(Effect.provide(cursorExecutorLayer)),
      ),
    turn: (session, input, emit) =>
      Effect.runPromise(
        runCursorTurn(session, input, emit).pipe(
          Effect.provide(cursorExecutorLayer),
        ),
      ),
    steer: (session, steer) => {
      const live = session.live
      if (live === undefined || live.canceled) return Promise.resolve(false)
      session.steerSequence += 1
      const steerId = `steer-${session.steerSequence}`
      return new Promise<boolean>((resolve) => {
        live.steers.set(steerId, resolve)
        session.connection.send({ type: "steer", steerId, text: steer.text })
      })
    },
    interrupt: (session) => {
      const live = session.live
      if (live !== undefined && !live.canceled) {
        live.canceled = true
        session.stopTools.abort()
        session.connection.send({ type: "cancel" })
      }
      return Promise.resolve()
    },
    close: (session) => {
      session.stopTools.abort()
      return Effect.runPromise(Scope.close(session.scope, Exit.void))
    },
    ended: (session) =>
      session.connection.exited.then(() => "Cursor's host ended."),
  })
}

export const cursorExecutor = makeCursorExecutor()

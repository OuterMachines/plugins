import type {
  ExecutorPlace,
  ExecutorPlaces,
  ExecutorPorts,
} from "@outer/processor/executor"
import {
  placeFolderAwaitsCheckout,
  placeFolderAwaitsCheckoutMessage,
  placeFolderAwaitsCheckoutNote,
  placeFolderOfPath,
  placeFoldersNamedIn,
  placeOutputFollowing,
} from "@outer/gate/contracts/place-call"
import type { PlaceAnswer, PlaceOperation } from "@outer/services/place"
import {
  Data,
  Duration,
  Effect,
  Option,
  Result,
  Schema,
  type Types,
} from "effect"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CODEX_RUNTIME_PACK_ENTRYPOINT,
  CODEX_RUNTIME_PACK_ID,
} from "#codex/codex-harness"
import { CODEX_PINNED_VERSION } from "#codex/version-policy"
import * as Base64 from "effect/encoding/Base64"

const CODEX_PLACE_TOOL = "codex_exec_server"
const CODEX_PLACE_SERVER = "codex-exec-server"
const CODEX_PLACE_ARGS = ["exec-server", "--listen", "stdio"] as const
const CODEX_PLACE_HOME_SCRIPT =
  'CODEX_HOME="${TMPDIR:-/tmp}/outer-codex-place" exec "$@"'
const CODEX_PLACE_OUTSIDE_HOME_SCRIPT =
  'CODEX_HOME="${TMPDIR:-/tmp}/outer-codex-place-outside" exec "$@"'
const CODEX_PLACE_OUTPUT_WAIT_MS = 25_000
const CODEX_PLACE_ID = /[^A-Za-z0-9_-]/gu
const CODEX_PLACE_ID_LENGTH = 64
const CODEX_IN_USE_ID = "in-use"
const CODEX_PLACE_WAIT_MS = 100
const CODEX_PLACE_INITIALIZE_ID = "outer-place-initialize"
const CODEX_PLACE_ERROR = -32_000
const CODEX_PLACE_MISSING = -32_004
const CODEX_INSTRUCTIONS_FILE = "AGENTS.md"
const CODEX_INSTRUCTIONS_OVERRIDE_FILE = "AGENTS.override.md"
const CODEX_PLACE_PROBES: ReadonlySet<string> = new Set([
  ".git",
  ".outer",
  CODEX_INSTRUCTIONS_FILE,
  CODEX_INSTRUCTIONS_OVERRIDE_FILE,
])
const CODEX_PLACE_MISSING_MESSAGE = "No such file or directory (os error 2)"
const CODEX_PLACE_OUTPUT_KEPT = 65_536
const CODEX_ZSH_QUIET_PRIORITY = ["+o", "bgnice"] as const
const CODEX_RUNNER_FOLDER_VARIABLES: ReadonlySet<string> = new Set([
  "HOME",
  "TMPDIR",
])

class CodexPlaceError extends Data.TaggedError("CodexPlaceError")<{
  readonly message: string
  readonly cause?: unknown
  readonly refused?: true
}> {}

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json)
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecordSchema)
const decodeJsonLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRecordSchema),
)

const RpcIdSchema = Schema.Union([Schema.Number, Schema.String])

const MetadataParamsSchema = Schema.Struct({ path: Schema.String })
const decodeMetadataParams = Schema.decodeUnknownOption(MetadataParamsSchema)

const InitializeParamsSchema = Schema.Struct({
  clientName: Schema.String,
  resumeSessionId: Schema.optional(Schema.NullOr(Schema.String)),
})
const decodeInitializeParams = Schema.decodeUnknownOption(
  InitializeParamsSchema,
)

const InitializeAnswerSchema = Schema.Struct({
  id: Schema.Literal(CODEX_PLACE_INITIALIZE_ID),
  result: Schema.optional(
    Schema.Struct({
      sessionId: Schema.String,
      environmentInfo: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            shell: Schema.Struct({ name: Schema.String, path: Schema.String }),
            cwd: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
})
const decodeInitializeAnswer = Schema.decodeUnknownOption(
  InitializeAnswerSchema,
)

const ProcessStartSchema = Schema.Struct({
  id: RpcIdSchema,
  method: Schema.Literal("process/start"),
  params: Schema.Struct({
    argv: Schema.Array(Schema.String),
    metadata: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          threadId: Schema.optional(Schema.NullOr(Schema.String)),
          toolCallId: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
})
const decodeProcessStart = Schema.decodeUnknownOption(ProcessStartSchema)

const FileEditSchema = Schema.Struct({
  path: Schema.String,
  dataBase64: Schema.optional(Schema.String),
  recursive: Schema.optional(Schema.NullOr(Schema.Boolean)),
})
const decodeFileEdit = Schema.decodeUnknownOption(FileEditSchema)

type CodexPlaceFileAnswer = PlaceAnswer | string | CodexPlaceError

type CodexPlaceFile = (
  place: CodexPlace,
  operation: PlaceOperation,
) => Promise<CodexPlaceFileAnswer>

type CodexPrefetched = {
  readonly at: number
  readonly answer: Promise<CodexPlaceFileAnswer>
}

const CODEX_PREFETCH_FRESH_MS = 2_000
const CODEX_SHOWN_PATCH_MS = 10 * 60_000
const CODEX_PATCH_PATH_HEADERS = [
  "*** Update File: ",
  "*** Add File: ",
  "*** Delete File: ",
  "*** Move to: ",
] as const

function patchPaths(patch: string) {
  return patch.split("\n").flatMap((line) => {
    const header = CODEX_PATCH_PATH_HEADERS.find((named) =>
      line.startsWith(named),
    )
    const path = header === undefined ? "" : line.slice(header.length).trim()
    return path.length === 0 ? [] : [path]
  })
}

function normalizedPath(path: string) {
  const parts: Array<string> = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

function patchPathIn(place: CodexPlace, named: string) {
  return normalizedPath(named.startsWith("/") ? named : `${place.cwd}/${named}`)
}

type CodexShownPatch = {
  readonly placeId: string
  readonly paths: ReadonlySet<string>
  readonly at: number
}

function fromFilePath(value: string): string {
  if (!value.startsWith("file://")) return value
  try {
    return fileURLToPath(value)
  } catch {
    return value
  }
}

function shownPatchOf(
  shown: ReadonlyMap<string, CodexShownPatch>,
  place: CodexPlace,
  operation: PlaceOperation,
) {
  if (!("path" in operation)) return undefined
  const asked = normalizedPath(fromFilePath(operation.path))
  for (const [toolCallId, patch] of [...shown].reverse())
    if (
      patch.placeId === place.id &&
      Date.now() - patch.at <= CODEX_SHOWN_PATCH_MS &&
      (patch.paths.has(asked) ||
        (operation.kind === "file.mkdir" &&
          [...patch.paths].some((path) => path.startsWith(`${asked}/`))))
    )
      return toolCallId
  return undefined
}

function plainlyInFolder(path: string, folder: string) {
  return (
    path.startsWith(`${folder}/`) &&
    path
      .slice(folder.length + 1)
      .split("/")
      .every((part) => part.length > 0 && part !== "." && part !== "..")
  )
}

function inPlaceFolder(
  operation: PlaceOperation,
  told: string,
  folder: string,
): PlaceOperation {
  if (
    told === folder ||
    !("path" in operation) ||
    (operation.path !== told && !operation.path.startsWith(`${told}/`))
  )
    return operation
  return { ...operation, path: `${folder}${operation.path.slice(told.length)}` }
}

function prefetchKey(place: CodexPlace, operation: PlaceOperation) {
  return operation.kind === "file.read" || operation.kind === "file.stat"
    ? `${place.id}\u0000${operation.kind}\u0000${operation.path}`
    : undefined
}

function folderListing(lane: CodexPlaceLane, place: CodexPlace) {
  const key = `${place.id}\u0000file.list\u0000${place.cwd}`
  const held = lane.fetched.get(key)
  if (held !== undefined && Date.now() - held.at <= CODEX_PREFETCH_FRESH_MS)
    return held.answer
  const listed = lane.file(place, { kind: "file.list", path: place.cwd })
  lane.fetched.set(key, { at: Date.now(), answer: listed })
  return listed
}

function heldFolderListing(lane: CodexPlaceLane, place: CodexPlace) {
  const held = lane.fetched.get(`${place.id}\u0000file.list\u0000${place.cwd}`)
  return held !== undefined && Date.now() - held.at <= CODEX_PREFETCH_FRESH_MS
    ? held.answer
    : undefined
}

function notAnsweredInTime(place: CodexPlace, path: string | undefined) {
  return new CodexPlaceError({
    message: `${place.place.name} did not answer in time, so whether ${path ?? "that path"} is there is not known; a later call asks it again.`,
  })
}

const missingStat: PlaceAnswer = {
  kind: "file.stat",
  exists: false,
  type: null,
  size: null,
}

function probedInFolder(
  lane: CodexPlaceLane,
  place: CodexPlace,
  path: string,
): Promise<CodexPlaceFileAnswer> {
  const name = path.slice(place.cwd.length + 1)
  return folderListing(lane, place).then((answer) => {
    if (
      typeof answer === "string" ||
      answer instanceof CodexPlaceError ||
      answer.kind !== "file.list"
    )
      return answer
    const entry = answer.entries.find(
      (listedEntry) => listedEntry.name === name,
    )
    return entry === undefined
      ? missingStat
      : { kind: "file.stat", exists: true, type: entry.type, size: 0 }
  })
}

function statUnderListedFolder(
  lane: CodexPlaceLane,
  place: CodexPlace,
  path: string,
  listing: Promise<CodexPlaceFileAnswer>,
): Promise<CodexPlaceFileAnswer> {
  const first = path.slice(place.cwd.length + 1).split("/")[0]
  return listing.then((answer) =>
    typeof answer !== "string" &&
    !(answer instanceof CodexPlaceError) &&
    answer.kind === "file.list" &&
    !answer.entries.some((entry) => entry.name === first)
      ? missingStat
      : lane.file(place, { kind: "file.stat", path }),
  )
}

function instructionsAnswer(
  lane: CodexPlaceLane,
  place: CodexPlace,
  operation: PlaceOperation,
): PlaceAnswer | undefined {
  if (
    (!place.primary && lane.places.get(CODEX_IN_USE_ID) !== place) ||
    (operation.kind !== "file.stat" && operation.kind !== "file.read") ||
    shownPatchOf(lane.shown, place, operation) !== undefined
  )
    return undefined
  const text = lane.instructions()
  if (text === undefined) return undefined
  if (operation.path === `${place.cwd}/${CODEX_INSTRUCTIONS_OVERRIDE_FILE}`)
    return operation.kind === "file.stat" ? missingStat : undefined
  if (operation.path !== `${place.cwd}/${CODEX_INSTRUCTIONS_FILE}`)
    return undefined
  const bytes = new TextEncoder().encode(text)
  return operation.kind === "file.stat"
    ? {
        kind: "file.stat",
        exists: true,
        type: "file",
        size: bytes.byteLength,
      }
    : {
        kind: "file.read",
        content: Base64.encode(bytes),
        size: bytes.byteLength,
      }
}

function prefetchedAnswer(
  lane: CodexPlaceLane,
  place: CodexPlace,
  operation: PlaceOperation,
): Promise<CodexPlaceFileAnswer> {
  const instructions = instructionsAnswer(lane, place, operation)
  if (instructions !== undefined) return Promise.resolve(instructions)
  if (
    operation.kind === "file.stat" &&
    operation.path.startsWith(`${place.cwd}/`)
  ) {
    const inFolder = operation.path.slice(place.cwd.length + 1)
    if (CODEX_PLACE_PROBES.has(inFolder))
      return probedInFolder(lane, place, operation.path)
    const listing = inFolder.includes("/")
      ? heldFolderListing(lane, place)
      : undefined
    if (listing !== undefined)
      return statUnderListedFolder(lane, place, operation.path, listing)
  }
  const key = prefetchKey(place, operation)
  const held = key === undefined ? undefined : lane.fetched.get(key)
  if (held !== undefined && Date.now() - held.at <= CODEX_PREFETCH_FRESH_MS)
    return held.answer
  const read =
    operation.kind === "file.stat"
      ? lane.fetched.get(
          prefetchKey(place, { kind: "file.read", path: operation.path }) ?? "",
        )
      : undefined
  const answer =
    read !== undefined && Date.now() - read.at <= CODEX_PREFETCH_FRESH_MS
      ? read.answer.then(statOfRead)
      : lane.file(place, operation)
  if (key !== undefined) lane.fetched.set(key, { at: Date.now(), answer })
  return answer
}

function statOfRead(answer: CodexPlaceFileAnswer): CodexPlaceFileAnswer {
  return typeof answer === "string" ||
    answer instanceof CodexPlaceError ||
    answer.kind !== "file.read"
    ? answer
    : { kind: "file.stat", exists: true, type: "file", size: answer.size }
}

type CodexDirectFile = {
  readonly operation: PlaceOperation
  readonly reply: (answer: PlaceAnswer) => JsonRecord | undefined
  readonly orExecServer: boolean
}

function placeEditOf(
  method: Schema.Json | undefined,
  params: Schema.Json | undefined,
): PlaceOperation | undefined {
  const edit = Option.getOrUndefined(decodeFileEdit(params))
  if (edit === undefined) return undefined
  const path = fromFilePath(edit.path)
  if (method === "fs/writeFile" && edit.dataBase64 !== undefined)
    return { kind: "file.write", path, content: edit.dataBase64 }
  if (method === "fs/remove")
    return { kind: "file.remove", path, recursive: edit.recursive === true }
  if (method === "fs/createDirectory") return { kind: "file.mkdir", path }
  return undefined
}

function outsideFolder(probed: string, folder: string) {
  const path = fromFilePath(probed)
  return path !== folder && !path.startsWith(`${folder}/`)
}

function wholeRead(content: string, size: number) {
  const bytes = Base64.decode(content)
  return Result.isSuccess(bytes) && bytes.success.byteLength === size
}

function directFileOf(message: JsonRecord): CodexDirectFile | undefined {
  const edit = placeEditOf(message.method, message.params)
  if (edit !== undefined)
    return {
      operation: edit,
      reply: (answer) =>
        answer.kind === edit.kind ? { result: {} } : undefined,
      orExecServer: false,
    }
  const named = Option.getOrUndefined(decodeMetadataParams(message.params))
  if (named === undefined) return undefined
  const path = fromFilePath(named.path)
  if (message.method === "fs/getMetadata")
    return {
      operation: { kind: "file.stat", path },
      reply: (answer): JsonRecord | undefined =>
        answer.kind !== "file.stat"
          ? undefined
          : !answer.exists
            ? {
                error: {
                  code: CODEX_PLACE_MISSING,
                  message: CODEX_PLACE_MISSING_MESSAGE,
                },
              }
            : {
                result: {
                  isDirectory: answer.type === "directory",
                  isFile: answer.type === "file",
                  isSymlink: answer.type === "symlink",
                  size: answer.size ?? 0,
                  createdAtMs: 0,
                  modifiedAtMs: 0,
                },
              },
      orExecServer: true,
    }
  if (message.method !== "fs/readFile") return undefined
  return {
    operation: { kind: "file.read", path },
    reply: (answer) =>
      answer.kind === "file.read" && wholeRead(answer.content, answer.size)
        ? { result: { dataBase64: answer.content } }
        : undefined,
    orExecServer: true,
  }
}

export type CodexPlace = {
  readonly id: string
  readonly place: ExecutorPlace
  readonly cwd: string
  readonly primary: boolean
}

export type CodexPlaceJudge = (call: {
  readonly place: CodexPlace
  readonly toolCallId: string | undefined
  readonly command: string
  readonly outsideSandbox?: true
}) => Promise<
  | { readonly allowed: true; readonly command?: string }
  | { readonly allowed: false; readonly message: string }
>

export type CodexPlaces = {
  readonly places: ReadonlyArray<CodexPlace>
  readonly token: string
  readonly url: (place: CodexPlace) => string
  readonly placeOf: (id: string | undefined) => CodexPlace | undefined
  readonly prefetch: (place: CodexPlace, patch: string) => void
  readonly shown: (place: CodexPlace, toolCallId: string, patch: string) => void
  readonly awaitingCheckout: (
    place: CodexPlace,
    patch: string,
  ) => Promise<string | undefined>
  readonly listAhead: (place: CodexPlace) => void
  readonly reach: (place: CodexPlace) => Effect.Effect<void>
  readonly startingTurn: <A, E, R>(
    starting: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>
  readonly close: () => Promise<void>
  readonly attach: (ports: ExecutorPorts, judge: CodexPlaceJudge) => void
  readonly detach: (ports: ExecutorPorts) => void
}

type CodexPlaceSeat = {
  ports: ExecutorPorts | undefined
  judge: CodexPlaceJudge | undefined
  epoch: number
  attachment: AbortController
  dropped: boolean
  readonly waiting: Array<() => void>
}

function seatAttach(
  seat: CodexPlaceSeat,
  ports: ExecutorPorts,
  judge: CodexPlaceJudge,
) {
  seat.ports = ports
  seat.judge = judge
  seat.epoch += 1
  seat.attachment = new AbortController()
  for (const wake of seat.waiting.splice(0)) wake()
}

function seatDetach(seat: CodexPlaceSeat) {
  seat.ports = undefined
  seat.judge = undefined
  seat.epoch += 1
  seat.attachment.abort()
}

function seatDrop(seat: CodexPlaceSeat) {
  seat.dropped = true
  for (const wake of seat.waiting.splice(0)) wake()
}

function seatAttached(seat: CodexPlaceSeat) {
  return seat.ports !== undefined || seat.dropped
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        seat.waiting.push(resolve)
      })
}

function seatCall(
  seat: CodexPlaceSeat,
  place: ExecutorPlace,
  toolCallId: string,
  operation: PlaceOperation,
  signal?: AbortSignal,
  approvedBy?: string,
) {
  const places = seat.ports?.places
  return places === undefined
    ? Effect.fail(
        new CodexPlaceError({
          message: `Codex reached ${place.name} between its Task's turns, so nothing ran there.`,
        }),
      )
    : placeCall({ places }, place, toolCallId, operation, signal, approvedBy)
}

class CodexPlacesInUse extends Map<string, CodexPlace> {
  readonly inUse: () => CodexPlace

  constructor(
    entries: ReadonlyArray<readonly [string, CodexPlace]>,
    inUse: () => CodexPlace,
  ) {
    super(entries)
    this.inUse = inUse
  }

  override get(id: string) {
    return id === CODEX_IN_USE_ID ? this.inUse() : super.get(id)
  }

  override has(id: string) {
    return id === CODEX_IN_USE_ID || super.has(id)
  }
}

type CodexPlaceLane = {
  readonly pull: (place: CodexPlace) => Promise<string | undefined>
  readonly thread: () => string | undefined
  readonly ownsThread?: (threadId: string) => boolean
  readonly folder: string
  readonly places: ReadonlyMap<string, CodexPlace>
  readonly processPlaces: Map<string, CodexPlace>
  readonly outsideProcesses: Set<string>
  readonly judge: CodexPlaceJudge
  readonly backend: (place: CodexPlace) => Promise<PlaceBackend>
  readonly outsideBackend: (place: CodexPlace) => Promise<PlaceBackend>
  readonly file: CodexPlaceFile
  readonly instructions: () => string | undefined
  readonly fetched: Map<string, CodexPrefetched>
  readonly shown: Map<string, CodexShownPatch>
  readonly absentFolder: (
    place: CodexPlace,
    folderNames: ReadonlyArray<string>,
  ) => Promise<string | undefined>
  readonly folderNames: ReadonlyArray<string>
}

type PlacePipe = {
  readonly processId: string
  readonly send: (line: string) => void
  readonly close: () => Promise<void>
}

type PipeOpen = (
  receive: (line: string) => void,
  ended: (reason: string) => void,
) => Promise<PlacePipe>

type PlaceClient = {
  readonly session: string
  socket: Bun.ServerWebSocket<SocketData> | undefined
  lost: boolean
}

type PlaceBackend = {
  readonly call: (client: PlaceClient, message: JsonRecord) => void
  readonly close: () => Promise<void>
}

type PlaceBackendState = {
  next: number
  real: { readonly folder: string; readonly shell: string } | undefined
}

type SocketData = {
  readonly id: string
  client?: PlaceClient
}

type JsonRecord = Schema.Schema.Type<typeof JsonRecordSchema>

const MAX_PIPE_LINE_CHARS = 32 * 1024 * 1024

function lines(onLine: (line: string) => void) {
  let buffer = ""
  return (chunk: string) => {
    buffer += chunk
    if (buffer.length > MAX_PIPE_LINE_CHARS) {
      buffer = ""
      return
    }
    const parts = buffer.split("\n")
    buffer = parts.pop() ?? ""
    for (const part of parts) if (part.trim().length > 0) onLine(part)
  }
}

function codexArgvWord(word: string) {
  return /^[\w@%+=:,./-]+$/u.test(word)
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`
}

function codexShellOptions(options: ReadonlyArray<string>) {
  for (let index = 0; index < options.length; index += 1) {
    const word = options[index] ?? ""
    if (["-o", "+o", "-O", "+O"].includes(word)) index += 1
    else if (
      !(word.startsWith("-") || word.startsWith("+")) ||
      word.slice(1).includes("c")
    )
      return false
  }
  return true
}

function codexPlaceCommand(argv: ReadonlyArray<string>) {
  const flag = argv.at(-2)
  return argv.length >= 3 &&
    ["bash", "sh", "zsh", "dash", "ksh"].includes(
      (argv[0] ?? "").split("/").at(-1) ?? "",
    ) &&
    (flag === "-c" || flag === "-lc") &&
    codexShellOptions(argv.slice(1, -2))
    ? { command: argv.at(-1) ?? "", at: argv.length - 1 }
    : { command: argv.map(codexArgvWord).join(" "), at: undefined }
}

function codexPlaceId(placeId: string) {
  return (
    placeId.replace(CODEX_PLACE_ID, "-").slice(0, CODEX_PLACE_ID_LENGTH) ||
    "place"
  )
}

export function codexPlaceIdsInstruction() {
  const example = "local-computer@studio"
  return `Every exec_command, apply_patch, view_image and request_permissions call names its environment: environment_id on the call, and in apply_patch a line *** Environment ID: <id> right after *** Begin Patch. Name ${CODEX_IN_USE_ID} for the place in use, the place to name unless you mean another; places use changes it from the next call. Another place's environment_id is its name with - for every character that is not a letter, digit, - or _: the place ${example} is ${codexPlaceId(example)}.`
}

function codexPlaceShell(os: string | null) {
  if (os === "linux") return { name: "bash", path: "/bin/bash" }
  if (os === "darwin") return { name: "zsh", path: "/bin/zsh" }
  return { name: "sh", path: "/bin/sh" }
}

function codexPlaceInfo(place: ExecutorPlace, folder: string) {
  return {
    shell: codexPlaceShell(place.os),
    executorVersion: CODEX_PINNED_VERSION,
    cwd: pathToFileURL(folder).href,
    ...(place.os === null
      ? {}
      : { platformOs: place.os === "darwin" ? "macos" : place.os }),
    capabilities: {},
  }
}

function folderPattern(folder: string) {
  return new RegExp(
    `${folder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=$|[^A-Za-z0-9._-])`,
    "gu",
  )
}

function folderMap(from: string, to: string) {
  if (from === to) return (text: string) => text
  const pairs = [
    [folderPattern(pathToFileURL(from).href), pathToFileURL(to).href],
    [folderPattern(from), to],
  ] as const
  return (text: string) =>
    pairs.reduce(
      (mapped, [pattern, replacement]) =>
        mapped.replace(pattern, () => replacement),
      text,
    )
}

function mappedJson(
  value: Schema.Json,
  map: (text: string) => string,
): Schema.Json {
  if (typeof value === "string") return map(value)
  if (Array.isArray(value)) return value.map((entry) => mappedJson(entry, map))
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        mappedJson(entry, map),
      ]),
    )
  return value
}

function rpcError(id: Schema.Json | undefined, message: string) {
  return JSON.stringify({
    id: id ?? null,
    error: { code: CODEX_PLACE_ERROR, message },
  })
}

function withoutRunnerFolders(value: Schema.Json): Schema.Json {
  const variables = Option.getOrUndefined(decodeJsonRecord(value))
  if (variables === undefined) return value
  return Object.fromEntries(
    Object.entries(variables).filter(
      ([name]) => !CODEX_RUNNER_FOLDER_VARIABLES.has(name),
    ),
  )
}

function inPlaceVariables(name: string, value: Schema.Json): Schema.Json {
  if (name === "env") return withoutRunnerFolders(value)
  if (name !== "envPolicy") return value
  const policy = Option.getOrUndefined(decodeJsonRecord(value))
  if (policy === undefined) return value
  return Object.fromEntries(
    Object.entries(policy).map(([key, entry]) => [
      key,
      key === "set" ? withoutRunnerFolders(entry) : entry,
    ]),
  )
}

function inPlaceEnvironment(params: JsonRecord): JsonRecord {
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => [
      name,
      inPlaceVariables(name, value),
    ]),
  )
}

function isCodexContextCall(operation: PlaceOperation) {
  return (
    operation.kind === "file.read" ||
    operation.kind === "file.stat" ||
    operation.kind === "file.list" ||
    operation.kind === "file.realpath" ||
    operation.kind === "session" ||
    (operation.kind === "process.start" &&
      operation.toolServer === CODEX_PLACE_SERVER)
  )
}

function placeCall(
  ports: Required<Pick<ExecutorPorts, "places">>,
  place: ExecutorPlace,
  toolCallId: string,
  operation: PlaceOperation,
  signal?: AbortSignal,
  approvedBy?: string,
) {
  const request: Types.Mutable<Parameters<ExecutorPlaces["call"]>[0]> = {
    placeId: place.placeId,
    toolCallId,
    toolName: CODEX_PLACE_TOOL,
    operation,
  }
  if (isCodexContextCall(operation)) request.context = true
  if (approvedBy !== undefined) request.approvedBy = approvedBy
  return Effect.tryPromise({
    try: () =>
      ports.places.call(request, signal === undefined ? undefined : { signal }),
    catch: (cause) =>
      new CodexPlaceError({
        message: `${place.name} was cut off while Codex spoke to it.`,
        cause,
      }),
  }).pipe(
    Effect.flatMap(
      (result): Effect.Effect<PlaceAnswer, CodexPlaceError> =>
        result.ok
          ? Effect.succeed(result.answer)
          : Effect.fail(
              new CodexPlaceError({
                message: result.message,
                ...(result.code === "refused" ? { refused: true } : {}),
              }),
            ),
    ),
  )
}

function execServerStart(outside: boolean): PlaceOperation {
  const start: Types.Mutable<
    Extract<PlaceOperation, { readonly kind: "process.start" }>
  > = {
    kind: "process.start",
    argv: [
      "/bin/sh",
      "-c",
      outside ? CODEX_PLACE_OUTSIDE_HOME_SCRIPT : CODEX_PLACE_HOME_SCRIPT,
      "outer-codex-place",
      {
        runtimePack: {
          packId: CODEX_RUNTIME_PACK_ID,
          entrypoint: CODEX_RUNTIME_PACK_ENTRYPOINT,
        },
      },
      ...CODEX_PLACE_ARGS,
    ],
    toolServer: CODEX_PLACE_SERVER,
  }
  if (outside) start.outsideSandbox = true
  return start
}

function routedPipe(input: {
  readonly seat: CodexPlaceSeat
  readonly place: ExecutorPlace
  readonly connection: string
  readonly outside: boolean
  readonly log: (message: string) => void
}): PipeOpen {
  const call = (operation: PlaceOperation, signal?: AbortSignal) =>
    Effect.runPromise(
      seatCall(input.seat, input.place, input.connection, operation, signal),
    )
  return async (receive, ended) => {
    const started = await call(execServerStart(input.outside))
    if (started.kind !== "process.start")
      throw new CodexPlaceError({
        message: `${input.place.name} did not start Codex's exec server.`,
      })
    if (input.outside && started.outsideSandbox !== true) {
      await call({ kind: "process.stop", processId: started.processId }).catch(
        () => undefined,
      )
      throw new CodexPlaceError({
        message: `${input.place.name}'s computer runs an older Outer that cannot run a command outside its sandbox, so nothing ran.`,
        refused: true,
      })
    }
    const processId = started.processId
    const stopping = new AbortController()
    const stdout = lines(receive)
    const state = { closed: false }
    const finish = (reason: string) => {
      if (state.closed) return
      state.closed = true
      stopping.abort()
      ended(reason)
    }
    void (async () => {
      let from = { stdout: 0, stderr: 0 }
      const stdoutDecoder = new TextDecoder()
      const stderrDecoder = new TextDecoder()
      while (!state.closed) {
        if (input.seat.ports === undefined) {
          if (input.seat.dropped) return
          await seatAttached(input.seat)
          continue
        }
        const epoch = input.seat.epoch
        const read = await call(
          {
            kind: "process.output",
            processId,
            from,
            waitMs: CODEX_PLACE_OUTPUT_WAIT_MS,
          },
          AbortSignal.any([stopping.signal, input.seat.attachment.signal]),
        ).catch((cause: CodexPlaceError) => cause)
        if (read instanceof CodexPlaceError) {
          if (state.closed) return
          if (input.seat.epoch !== epoch) continue
          finish(read.message)
          return
        }
        if (read.kind !== "process.output") {
          finish(
            `${input.place.name} answered Codex's output with ${read.kind}.`,
          )
          return
        }
        const following = placeOutputFollowing(from, read.output)
        if (!following.ok) {
          finish(following.reason)
          return
        }
        from = following.reached
        for (const piece of read.output) {
          const raw = Result.getOrElse(
            Base64.decode(piece.data),
            () => new Uint8Array(),
          )
          if (piece.stream === "stdout")
            stdout(stdoutDecoder.decode(raw, { stream: true }))
          else
            input.log(
              `Codex exec server in ${input.place.name}: ${stderrDecoder.decode(raw, { stream: true })}`,
            )
        }
        if (read.notes !== undefined)
          input.log(`Codex exec server in ${input.place.name}: ${read.notes}`)
        if (read.exit !== null) {
          finish(
            `Codex's exec server in ${input.place.name} exited (${read.exit.exitCode ?? read.exit.signal ?? "null"}).`,
          )
          return
        }
      }
    })()
    const queued: Array<string> = []
    let writing: Promise<void> | undefined
    const flush = async () => {
      while (queued.length > 0 && !state.closed) {
        if (input.seat.ports === undefined) {
          if (input.seat.dropped) break
          await seatAttached(input.seat)
          continue
        }
        const batch = queued.splice(0)
        await call({
          kind: "process.write",
          processId,
          data: Base64.encode(
            new TextEncoder().encode(`${batch.join("\n")}\n`),
          ),
        }).catch((cause: CodexPlaceError) => finish(cause.message))
      }
      writing = undefined
    }
    return {
      processId,
      send: (line) => {
        queued.push(line)
        writing ??= flush()
      },
      close: async () => {
        if (!state.closed) {
          state.closed = true
          stopping.abort()
        }
        await call({ kind: "process.stop", processId }).catch(() => undefined)
      },
    }
  }
}

type CodexPlaceBridge = {
  readonly token: string
  readonly port: number
  readonly close: () => Promise<void>
}

export type CodexPlaceDirectory = {
  readonly lanes: Set<CodexPlaceLane>
  readonly processes: Map<string, CodexPlaceLane>
  readonly clients: Map<string, PlaceClient>
  readonly claimHostPort: ExecutorPorts["claimLocalHttpPort"]
  bridge: Promise<CodexPlaceBridge> | undefined
  starting: CodexPlaceLane | undefined
}

export function codexPlaceDirectory(
  claimHostPort?: ExecutorPorts["claimLocalHttpPort"],
): CodexPlaceDirectory {
  return {
    lanes: new Set(),
    processes: new Map(),
    clients: new Map(),
    claimHostPort,
    bridge: undefined,
    starting: undefined,
  }
}

export function closeCodexPlaceBridge(directory: CodexPlaceDirectory) {
  const bridge = directory.bridge
  directory.bridge = undefined
  return bridge === undefined
    ? Promise.resolve()
    : bridge.then(
        (open) => open.close(),
        () => undefined,
      )
}

function placeOfLanes(directory: CodexPlaceDirectory, id: string) {
  const starting = directory.starting
  const pinned = starting?.places.get(id)
  if (
    starting !== undefined &&
    pinned !== undefined &&
    directory.lanes.has(starting)
  )
    return { lane: starting, place: pinned }
  const lanes = [...directory.lanes].reverse()
  for (const lane of lanes) {
    const place = lane.places.get(id)
    if (place !== undefined) return { lane, place }
  }
  return undefined
}

function processIdOf(message: JsonRecord) {
  const processId = Option.getOrUndefined(
    decodeJsonRecord(message.params),
  )?.processId
  return typeof processId === "string" ? processId : undefined
}

function sendTo(client: PlaceClient, message: JsonRecord) {
  client.socket?.send(JSON.stringify(message))
}

type PlaceBackendWaiting = {
  readonly client: PlaceClient
  readonly id: Schema.Json
  starts?: { readonly job: string; readonly command: string }
  cwd?: string
}

function connectBackend(input: {
  readonly open: PipeOpen
  readonly place: CodexPlace
  readonly folder: string
  readonly folders: ReadonlySet<string>
  readonly ended: () => void
  readonly track: (operation: PlaceOperation) => Promise<void>
  readonly explain: (
    texts: ReadonlyArray<string>,
  ) => Promise<string | undefined>
  readonly log: (message: string) => void
}): Promise<PlaceBackend> {
  const told = {
    folder: input.folder,
    shell: codexPlaceShell(input.place.place.os).path,
  }
  const pending = new Map<string, PlaceBackendWaiting>()
  const processes = new Map<string, PlaceClient>()
  const commands = new Map<string, string>()
  const outputs = new Map<string, string>()
  const shifts = new Map<string, number>()
  const tails = new Map<string, Promise<void>>()
  const relayed = async (
    owner: PlaceClient,
    processId: string,
    message: JsonRecord,
  ) => {
    const params = Option.getOrElse(
      decodeJsonRecord(message.params),
      (): JsonRecord => ({}),
    )
    const shift = shifts.get(processId) ?? 0
    const seq = typeof params.seq === "number" ? params.seq : undefined
    const at = (by: number): JsonRecord =>
      seq === undefined || by === 0
        ? message
        : { ...message, params: { ...params, seq: seq + by } }
    if (message.method === "process/output" && typeof params.chunk === "string")
      outputs.set(
        processId,
        `${outputs.get(processId) ?? ""}${Result.getOrElse(
          Result.map(Base64.decode(params.chunk), (bytes) =>
            new TextDecoder().decode(bytes),
          ),
          () => "",
        )}`.slice(-CODEX_PLACE_OUTPUT_KEPT),
      )
    const note =
      message.method === "process/exited" &&
      seq !== undefined &&
      typeof params.exitCode === "number" &&
      params.exitCode !== 0
        ? await input
            .explain([
              commands.get(processId) ?? "",
              outputs.get(processId) ?? "",
            ])
            .catch(() => undefined)
        : undefined
    if (note !== undefined && seq !== undefined) {
      sendTo(owner, {
        method: "process/output",
        params: {
          processId,
          seq: seq + shift,
          stream: "stderr",
          chunk: Base64.encode(new TextEncoder().encode(`\n${note}\n`)),
        },
      })
      shifts.set(processId, shift + 1)
      sendTo(owner, at(shift + 1))
      return
    }
    sendTo(owner, at(shift))
    if (message.method === "process/closed") {
      commands.delete(processId)
      outputs.delete(processId)
      shifts.delete(processId)
      tails.delete(processId)
    }
  }
  const relay = (
    owner: PlaceClient,
    processId: string,
    message: JsonRecord,
  ) => {
    const tail = (tails.get(processId) ?? Promise.resolve())
      .then(() => relayed(owner, processId, message))
      .catch(() => undefined)
    tails.set(processId, tail)
  }
  const jobs = new Map<string, Promise<void>>()
  const server = { processId: "" }
  const jobStep = (job: string, operation: PlaceOperation) => {
    const step = (jobs.get(job) ?? Promise.resolve()).then(() =>
      input.track(operation),
    )
    jobs.set(job, step)
    return step
  }
  const clients = new Set<PlaceClient>()
  const state: PlaceBackendState = { next: 0, real: undefined }
  let initialized: (line: string) => void = () => undefined
  const answered = new Promise<string>((resolve) => {
    initialized = resolve
  })
  const receive = (line: string) => {
    const real = state.real
    if (real === undefined) {
      initialized(line)
      return
    }
    const message = Option.getOrUndefined(decodeJsonLine(line))
    if (message === undefined) return
    const mapped = Option.getOrElse(
      decodeJsonRecord(
        mappedJson(message, folderMap(real.folder, told.folder)),
      ),
      () => message,
    )
    const answered = mapped.method === undefined ? mapped.id : undefined
    if (typeof answered === "string") {
      const waiting = pending.get(answered)
      if (waiting === undefined) return
      pending.delete(answered)
      if (waiting.starts !== undefined && mapped.error === undefined)
        void jobStep(waiting.starts.job, {
          kind: "process.job",
          processId: server.processId,
          job: waiting.starts.job,
          command: `a Codex exec session running ${waiting.starts.command}`,
          stop: Base64.encode(
            new TextEncoder().encode(
              `${JSON.stringify({
                id: `outer-place-stop-${waiting.starts.job}`,
                method: "process/terminate",
                params: { processId: waiting.starts.job },
              })}\n`,
            ),
          ),
        })
      const refused = decodeJsonRecord(mapped.error)
      if (waiting.cwd !== undefined && Option.isSome(refused)) {
        const cwd = waiting.cwd
        void input
          .explain([cwd])
          .catch(() => undefined)
          .then((note) =>
            sendTo(waiting.client, {
              ...mapped,
              id: waiting.id,
              ...(note === undefined
                ? {}
                : {
                    error: {
                      ...refused.value,
                      message: `${typeof refused.value.message === "string" ? refused.value.message : "Codex's exec server refused it"}: ${cwd} could not be used. ${note}`,
                    },
                  }),
            }),
          )
        return
      }
      sendTo(waiting.client, { ...mapped, id: waiting.id })
      return
    }
    const processId = processIdOf(mapped)
    if (
      mapped.method === "process/closed" &&
      processId !== undefined &&
      jobs.has(processId)
    )
      void jobStep(processId, {
        kind: "process.job_ended",
        processId: server.processId,
        job: processId,
      }).then(() => {
        jobs.delete(processId)
      })
    const owner = processId === undefined ? undefined : processes.get(processId)
    if (owner !== undefined && processId !== undefined) {
      if (mapped.method === "process/closed") processes.delete(processId)
      relay(owner, processId, mapped)
      return
    }
    for (const client of clients) sendTo(client, mapped)
  }
  const ended = (reason: string) => {
    if (state.real === undefined)
      initialized(rpcError(CODEX_PLACE_INITIALIZE_ID, reason))
    input.ended()
    input.log(
      `Codex's exec server in ${input.place.place.name} ended: ${reason}`,
    )
    const cut = new Set([
      ...[...pending.values()].map((waiting) => waiting.client),
      ...processes.values(),
    ])
    for (const client of cut) {
      client.lost = true
      client.socket?.close(1011, reason.slice(0, 120))
    }
    clients.clear()
    pending.clear()
    processes.clear()
    commands.clear()
    outputs.clear()
    shifts.clear()
    tails.clear()
    jobs.clear()
  }
  return input.open(receive, ended).then(async (pipe) => {
    server.processId = pipe.processId
    pipe.send(
      JSON.stringify({
        id: CODEX_PLACE_INITIALIZE_ID,
        method: "initialize",
        params: { clientName: "outer-codex-place", resumeSessionId: null },
      }),
    )
    const answer = Option.getOrUndefined(
      Option.flatMap(decodeJsonLine(await answered), decodeInitializeAnswer),
    )
    if (answer?.result === undefined) {
      await pipe.close()
      throw new CodexPlaceError({
        message: `Codex's exec server in ${input.place.place.name} did not start: ${answer?.error?.message ?? "it gave no answer"}`,
      })
    }
    pipe.send(JSON.stringify({ method: "initialized", params: {} }))
    const info = answer.result.environmentInfo ?? undefined
    const cwd = info?.cwd ?? undefined
    const reported = cwd === undefined ? told.folder : fromFilePath(cwd)
    const real = {
      folder: reported,
      shell: info?.shell.path ?? told.shell,
    }
    state.real = real
    const toPlace = [...new Set([told.folder, ...input.folders])]
      .sort((left, right) => right.length - left.length)
      .map((folder) => folderMap(folder, real.folder))
      .reduce(
        (mapped, map) => (text: string) => map(mapped(text)),
        (text: string) => text,
      )
    const startInPlace = (params: JsonRecord): JsonRecord => {
      const placed = inPlaceEnvironment(params)
      const argv = placed.argv
      if (!Array.isArray(argv) || argv[0] !== told.shell) return placed
      const shell = real.shell
      return {
        ...placed,
        argv: [
          shell,
          ...(shell.split("/").at(-1) === "zsh"
            ? CODEX_ZSH_QUIET_PRIORITY
            : []),
          ...argv.slice(1),
        ],
      }
    }
    return {
      call: (client, message) => {
        clients.add(client)
        const mapped = Option.getOrElse(
          decodeJsonRecord(mappedJson(message, toPlace)),
          () => message,
        )
        const params = Option.getOrUndefined(decodeJsonRecord(mapped.params))
        const shelled =
          mapped.method === "process/start" && params !== undefined
            ? { ...mapped, params: startInPlace(params) }
            : mapped
        const processId = processIdOf(message)
        const started = Option.getOrUndefined(decodeProcessStart(message))
          ?.params.argv
        if (message.method === "process/start" && processId !== undefined) {
          processes.set(processId, client)
          if (started !== undefined)
            commands.set(processId, codexPlaceCommand(started).command)
        }
        if (message.id === undefined || message.id === null) {
          pipe.send(JSON.stringify(shelled))
          return
        }
        state.next += 1
        const id = `outer-place-${state.next}`
        const argv = Option.getOrUndefined(decodeProcessStart(message))?.params
          .argv
        const startsIn = Option.getOrUndefined(
          decodeJsonRecord(message.params),
        )?.cwd
        const waiting: PlaceBackendWaiting = { client, id: message.id }
        if (message.method === "process/start" && typeof startsIn === "string")
          waiting.cwd = fromFilePath(startsIn)
        if (
          message.method === "process/start" &&
          processId !== undefined &&
          argv !== undefined
        )
          waiting.starts = {
            job: processId,
            command: codexPlaceCommand(argv).command,
          }
        pending.set(id, waiting)
        pipe.send(JSON.stringify({ ...shelled, id }))
      },
      close: () => pipe.close(),
    }
  })
}

function escalatedStart(message: JsonRecord) {
  if (message.method !== "process/start") return false
  const params = Option.getOrUndefined(decodeJsonRecord(message.params))
  const toolCallId = Option.getOrUndefined(decodeProcessStart(message))?.params
    .metadata?.toolCallId
  return (
    params !== undefined &&
    (params.sandbox === undefined || params.sandbox === null) &&
    toolCallId !== undefined &&
    toolCallId !== null
  )
}

function withoutCodexSandbox(message: JsonRecord): JsonRecord {
  const params = Option.getOrUndefined(decodeJsonRecord(message.params))
  return message.method !== "process/start" ||
    params === undefined ||
    params.sandbox === undefined
    ? message
    : {
        ...message,
        params: Object.fromEntries(
          Object.entries(params).filter(([name]) => name !== "sandbox"),
        ),
      }
}

function judgedStart(input: {
  readonly lane: CodexPlaceLane
  readonly place: CodexPlace
  readonly message: JsonRecord
  readonly outside: boolean
}): Promise<
  | { readonly allowed: true; readonly message: JsonRecord }
  | { readonly allowed: false; readonly reason: string }
> {
  const started = Option.getOrUndefined(decodeProcessStart(input.message))
  if (started === undefined)
    return Promise.resolve({ allowed: true, message: input.message })
  const toolCallId = started.params.metadata?.toolCallId ?? undefined
  const invocation = codexPlaceCommand(started.params.argv)
  const call: Types.Mutable<Parameters<CodexPlaceJudge>[0]> = {
    place: input.place,
    toolCallId,
    command: invocation.command,
  }
  if (input.outside) call.outsideSandbox = true
  return input.lane.judge(call).then(
    (decision) => {
      if (!decision.allowed)
        return { allowed: false as const, reason: decision.message }
      if (
        decision.command === undefined ||
        decision.command === invocation.command ||
        invocation.at === undefined
      )
        return { allowed: true as const, message: input.message }
      const argv = [...started.params.argv]
      argv[invocation.at] = decision.command
      const params = Option.getOrElse(
        decodeJsonRecord(input.message.params),
        () => ({}),
      )
      return {
        allowed: true as const,
        message: { ...input.message, params: { ...params, argv } },
      }
    },
    (cause: Error) => ({
      allowed: false as const,
      reason: `Outer could not check this command in ${input.place.place.name}: ${cause.message}`,
    }),
  )
}

function pathCandidatesOf(message: JsonRecord): ReadonlyArray<string> {
  const params = Option.getOrUndefined(decodeJsonRecord(message.params))
  if (params === undefined) return []
  const candidates: Array<string> = []
  for (const field of ["path", "cwd", "from", "to"] as const) {
    const value = params[field]
    if (typeof value === "string" && value.length > 0) {
      candidates.push(normalizedPath(fromFilePath(value)))
    }
  }
  return candidates
}

function laneOf(
  directory: CodexPlaceDirectory,
  home: CodexPlaceLane,
  message: JsonRecord,
): CodexPlaceLane | undefined {
  const thread = Option.getOrUndefined(decodeProcessStart(message))?.params
    .metadata?.threadId
  if (thread !== undefined && thread !== null)
    for (const lane of directory.lanes)
      if (
        lane.ownsThread !== undefined
          ? lane.ownsThread(thread)
          : lane.thread() === thread
      )
        return lane
  const processId = processIdOf(message)
  const running =
    processId === undefined ? undefined : directory.processes.get(processId)
  if (running !== undefined && directory.lanes.has(running)) return running
  const candidates = pathCandidatesOf(message)
  if (candidates.length > 0) {
    const matched = [...directory.lanes]
      .filter((lane) => {
        const folder = normalizedPath(lane.folder)
        return candidates.some(
          (candidate) =>
            candidate === folder || candidate.startsWith(`${folder}/`),
        )
      })
      .sort((left, right) => right.folder.length - left.folder.length)
    if (matched[0] !== undefined) return matched[0]
    const direct = directFileOf(message)
    if (direct !== undefined) {
      const patched = [...directory.lanes].filter((lane) => {
        for (const place of lane.places.values()) {
          if (shownPatchOf(lane.shown, place, direct.operation) !== undefined)
            return true
        }
        return false
      })
      if (patched.length === 1) return patched[0]
    }
  }
  return directory.lanes.size <= 1 ? home : undefined
}

function probedPlace(
  directory: CodexPlaceDirectory,
  environment: string,
  place: CodexPlace,
  message: JsonRecord,
) {
  const home = placeOfLanes(directory, environment)?.lane
  if (home === undefined) return place
  const owner = laneOf(directory, home, message)
  return owner?.places.get(environment) ?? place
}

function openCodexPlaceBridge(input: {
  readonly directory: CodexPlaceDirectory
  readonly ports: ExecutorPorts
}): Effect.Effect<CodexPlaceBridge, CodexPlaceError> {
  const directory = input.directory
  const log = input.ports.log
  return Effect.gen(function* () {
    const claimed = yield* Effect.tryPromise({
      try: async () => directory.claimHostPort?.(),
      catch: (cause) =>
        new CodexPlaceError({
          message: `Outer could not claim the loopback port Codex reaches its places through: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    })
    const token = crypto.randomUUID()
    const sockets = new Set<Bun.ServerWebSocket<SocketData>>()
    const answer = (
      socket: Bun.ServerWebSocket<SocketData>,
      message: JsonRecord,
    ) => socket.send(JSON.stringify(message))
    const handshake = (
      socket: Bun.ServerWebSocket<SocketData>,
      place: CodexPlace,
      id: Schema.Json,
      params: Schema.Json | undefined,
    ) => {
      const resumed =
        Option.getOrUndefined(decodeInitializeParams(params))
          ?.resumeSessionId ?? undefined
      const known =
        resumed === undefined ? undefined : directory.clients.get(resumed)
      if (resumed !== undefined && (known === undefined || known.lost)) {
        socket.send(rpcError(id, `unknown session id ${resumed}`))
        return
      }
      const client: PlaceClient = known ?? {
        session: crypto.randomUUID(),
        socket: undefined,
        lost: false,
      }
      client.socket = socket
      directory.clients.set(client.session, client)
      socket.data.client = client
      answer(socket, {
        id,
        result: {
          sessionId: client.session,
          environmentInfo: codexPlaceInfo(place.place, place.cwd),
        },
      })
    }
    const routed = (
      socket: Bun.ServerWebSocket<SocketData>,
      place: CodexPlace,
      message: JsonRecord,
    ) => {
      const client = socket.data.client
      const id = message.id
      if (client === undefined) {
        if (id !== undefined)
          socket.send(rpcError(id, "This connection did not initialize."))
        return
      }
      const home = placeOfLanes(directory, socket.data.id)?.lane
      if (home === undefined) {
        if (id !== undefined)
          socket.send(
            rpcError(
              id,
              `${place.place.name} is no longer a place of a Task on this Codex, so Outer did not run it.`,
            ),
          )
        return
      }
      const owner = laneOf(directory, home, message)
      if (owner === undefined) {
        if (id !== undefined)
          socket.send(
            rpcError(
              id,
              `This call did not name a Task thread or folder while multiple Tasks share this Codex host, so Outer refused it.`,
            ),
          )
        return
      }
      const processId = processIdOf(message)
      const target =
        (processId === undefined
          ? undefined
          : owner.processPlaces.get(processId)) ??
        owner.places.get(socket.data.id)
      if (target === undefined) {
        if (id !== undefined)
          socket.send(
            rpcError(
              id,
              `${place.place.name} is not a place of the Task this call belongs to, so Outer did not run it.`,
            ),
          )
        return
      }
      const direct = id === undefined ? undefined : directFileOf(message)
      if (
        message.method !== "fs/readFile" &&
        message.method !== "fs/getMetadata"
      )
        owner.fetched.clear()
      if (direct !== undefined) {
        const asked = prefetchedAnswer(owner, target, direct.operation)
        void (
          message.method === "fs/getMetadata" && directory.starting === owner
            ? Promise.race([
                asked,
                new Promise<CodexPlaceFileAnswer>((done) =>
                  setTimeout(
                    () =>
                      done(
                        notAnsweredInTime(
                          target,
                          Option.getOrUndefined(
                            decodeMetadataParams(message.params),
                          )?.path,
                        ),
                      ),
                    CODEX_PLACE_WAIT_MS,
                  ),
                ),
              ])
            : asked
        ).then((answered) => {
          const reply =
            typeof answered === "string" || answered instanceof CodexPlaceError
              ? undefined
              : direct.reply(answered)
          if (reply !== undefined) {
            sendTo(client, { id: id ?? null, ...reply })
            return
          }
          if (
            typeof answered === "string" &&
            placeFolderAwaitsCheckout(answered)
          ) {
            sendTo(client, {
              id: id ?? null,
              error: { code: CODEX_PLACE_MISSING, message: answered },
            })
            return
          }
          if (direct.orExecServer && !(answered instanceof CodexPlaceError)) {
            viaExecServer(client, owner, target, message)
            return
          }
          sendTo(client, {
            id: id ?? null,
            error: {
              code: CODEX_PLACE_ERROR,
              message:
                typeof answered === "string"
                  ? answered
                  : answered instanceof CodexPlaceError
                    ? answered.message
                    : `${target.place.name} answered ${direct.operation.kind} with ${answered.kind}.`,
            },
          })
        })
        return
      }
      viaExecServer(client, owner, target, message)
    }
    const viaExecServer = (
      client: PlaceClient,
      owner: CodexPlaceLane,
      target: CodexPlace,
      message: JsonRecord,
    ) => {
      const id = message.id
      const pulled =
        message.method !== "process/start" &&
        !(
          typeof message.method === "string" && message.method.startsWith("fs/")
        )
          ? Promise.resolve(undefined)
          : owner.pull(target)
      const ready = Promise.all([owner.backend(target), pulled])
      if (
        message.method === "fs/getMetadata" &&
        id !== undefined &&
        directory.starting === owner
      ) {
        let answered = false
        const unanswered = setTimeout(() => {
          answered = true
          client.socket?.send(
            rpcError(
              id,
              notAnsweredInTime(
                target,
                Option.getOrUndefined(decodeMetadataParams(message.params))
                  ?.path,
              ).message,
            ),
          )
        }, CODEX_PLACE_WAIT_MS)
        void ready.then(
          ([backend, refused]) => {
            clearTimeout(unanswered)
            if (answered) return
            if (refused === undefined) backend.call(client, message)
            else client.socket?.send(rpcError(id, refused))
          },
          (cause: Error) => {
            clearTimeout(unanswered)
            if (!answered)
              client.socket?.send(
                rpcError(
                  id,
                  cause.message.startsWith(target.place.name)
                    ? cause.message
                    : `${target.place.name} could not be reached: ${cause.message}`,
                ),
              )
          },
        )
        return
      }
      const unopened = (cause: Error) => {
        if (id !== undefined) client.socket?.send(rpcError(id, cause.message))
      }
      void ready.then(
        ([backend, refused]) => {
          if (refused !== undefined) {
            if (id !== undefined) client.socket?.send(rpcError(id, refused))
            return
          }
          if (message.method !== "process/start") {
            const processId = processIdOf(message)
            if (
              processId === undefined ||
              !owner.outsideProcesses.has(processId)
            ) {
              backend.call(client, message)
              return
            }
            void owner
              .outsideBackend(target)
              .then((outside) => outside.call(client, message), unopened)
            return
          }
          const outside = escalatedStart(message)
          const chosen = outside
            ? owner.outsideBackend(target)
            : Promise.resolve(backend)
          void chosen.then(
            (started) =>
              judgedStart({
                lane: owner,
                place: target,
                message: withoutCodexSandbox(message),
                outside,
              }).then((decision) => {
                if (!decision.allowed) {
                  client.socket?.send(rpcError(id, decision.reason))
                  return
                }
                const processId = processIdOf(decision.message)
                if (processId !== undefined) {
                  directory.processes.set(processId, owner)
                  owner.processPlaces.set(processId, target)
                  if (outside) owner.outsideProcesses.add(processId)
                }
                started.call(client, decision.message)
              }),
            unopened,
          )
        },
        (cause: Error) => {
          log(
            `Codex could not reach ${target.place.name} for ${typeof message.method === "string" ? message.method : "a call"}: ${cause.message}`,
          )
          if (id !== undefined)
            client.socket?.send(
              rpcError(
                id,
                cause.message.startsWith(target.place.name)
                  ? cause.message
                  : `${target.place.name} could not be reached: ${cause.message}`,
              ),
            )
        },
      )
    }
    const server = yield* Effect.try({
      try: () =>
        Bun.serve<SocketData>({
          hostname: "127.0.0.1",
          port: claimed?.port ?? 0,
          idleTimeout: 0,
          fetch: (request, served) => {
            const id = new URL(request.url).pathname.slice(1)
            if (
              request.headers.get("authorization") !== `Bearer ${token}` ||
              placeOfLanes(directory, id) === undefined
            )
              return new Response(null, { status: 403 })
            return served.upgrade(request, { data: { id } })
              ? undefined
              : new Response(null, { status: 400 })
          },
          websocket: {
            open: (socket) => {
              sockets.add(socket)
            },
            message: (socket, raw) => {
              const place = placeOfLanes(directory, socket.data.id)?.place
              const message = Option.getOrUndefined(
                decodeJsonLine(
                  typeof raw === "string" ? raw : new TextDecoder().decode(raw),
                ),
              )
              if (place === undefined || message === undefined) return
              const id = message.id
              const method = message.method
              if (method === "initialize" && id !== undefined) {
                handshake(socket, place, id, message.params)
                return
              }
              if (method === "initialized") return
              if (method === "environment/info" && id !== undefined) {
                answer(socket, {
                  id,
                  result: codexPlaceInfo(place.place, place.cwd),
                })
                return
              }
              if (method === "environment/status" && id !== undefined) {
                answer(socket, { id, result: { status: "ready" } })
                return
              }
              const probed =
                method === "fs/getMetadata"
                  ? Option.getOrUndefined(decodeMetadataParams(message.params))
                      ?.path
                  : undefined
              const probing =
                probed !== undefined &&
                CODEX_PLACE_PROBES.has(probed.split("/").at(-1) ?? "")
                  ? probedPlace(directory, socket.data.id, place, message)
                  : undefined
              if (
                probed !== undefined &&
                id !== undefined &&
                probing !== undefined &&
                (!probing.primary || outsideFolder(probed, probing.cwd))
              ) {
                answer(socket, {
                  id,
                  error: {
                    code: CODEX_PLACE_MISSING,
                    message: CODEX_PLACE_MISSING_MESSAGE,
                  },
                })
                return
              }
              routed(socket, place, message)
            },
            close: (socket) => {
              sockets.delete(socket)
              const client = socket.data.client
              if (client !== undefined && client.socket === socket)
                client.socket = undefined
            },
          },
        }),
      catch: (cause) => {
        claimed?.release()
        return new CodexPlaceError({
          message:
            "Outer could not open the loopback address Codex reaches its places through.",
          cause,
        })
      },
    })
    return {
      token,
      port: server.port ?? 0,
      close: async () => {
        for (const socket of sockets) socket.close(1001, "Codex closed")
        await server.stop(true)
        claimed?.release()
      },
    } satisfies CodexPlaceBridge
  })
}

function codexPlaceBridge(input: {
  readonly directory: CodexPlaceDirectory
  readonly ports: ExecutorPorts
}) {
  return Effect.gen(function* () {
    const held = input.directory.bridge
    if (held !== undefined) {
      const reused = yield* Effect.tryPromise({
        try: () => held,
        catch: () => undefined,
      }).pipe(Effect.option)
      if (reused._tag === "Some") return reused.value
      if (input.directory.bridge === held) input.directory.bridge = undefined
    }
    const opened = Effect.runPromise(openCodexPlaceBridge(input))
    input.directory.bridge = opened
    return yield* Effect.tryPromise({
      try: () => opened,
      catch: (cause) =>
        cause instanceof CodexPlaceError
          ? cause
          : new CodexPlaceError({
              message:
                "Outer could not open the loopback address Codex reaches its places through.",
              cause,
            }),
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (input.directory.bridge === opened)
            input.directory.bridge = undefined
        }),
      ),
    )
  })
}

function seatedFolder(
  places: ExecutorPlaces,
  place: ExecutorPlace,
): Effect.Effect<string, CodexPlaceError> {
  return placeCall(
    { places },
    place,
    `codex-place-session:${crypto.randomUUID()}`,
    { kind: "session" },
  ).pipe(
    Effect.flatMap((answer) =>
      answer.kind === "session"
        ? Effect.succeed(answer.folder)
        : Effect.fail(
            new CodexPlaceError({
              message: `${place.name} did not say where this Task's folder is.`,
            }),
          ),
    ),
  )
}

function namesPlace(place: ExecutorPlace, name: string | undefined) {
  return name !== undefined && (place.placeId === name || place.name === name)
}

function orderedPlaces(
  listed: ReadonlyArray<ExecutorPlace>,
  defaultPlace: string,
) {
  const first =
    listed.find((place) => namesPlace(place, defaultPlace)) ??
    listed.find((place) => place.default) ??
    listed[0]
  if (first === undefined) return undefined
  return {
    first,
    ordered: [
      first,
      ...listed.filter((place) => place !== first && place.default),
      ...listed.filter((place) => place !== first && !place.default),
    ],
  }
}

export function openCodexPlaces(input: {
  readonly ports: ExecutorPorts
  readonly thread: () => string | undefined
  readonly ownsThread?: (threadId: string) => boolean
  readonly judge: CodexPlaceJudge
  readonly directory: CodexPlaceDirectory
  readonly hostingPlaces?: ReadonlyArray<string>
  readonly folderNames: ReadonlyArray<string>
}): Effect.Effect<CodexPlaces | undefined, CodexPlaceError> {
  return Effect.gen(function* () {
    const places = input.ports.places
    const list = places?.list
    const defaultPlace = places?.defaultPlace
    if (
      places === undefined ||
      list === undefined ||
      defaultPlace === undefined
    )
      return undefined
    const listed = yield* Effect.tryPromise({
      try: () => list(),
      catch: (cause) =>
        new CodexPlaceError({
          message: "Outer could not list this Task's places for Codex.",
          cause,
        }),
    })
    const hosting = input.hostingPlaces
    const found = orderedPlaces(
      hosting === undefined
        ? listed
        : listed.filter(
            (place) =>
              namesPlace(place, defaultPlace) ||
              hosting.some((name) => namesPlace(place, name)),
          ),
      defaultPlace,
    )
    if (found === undefined)
      return yield* new CodexPlaceError({
        message: `${defaultPlace}, this Task's place in use, is not one of its places, so Codex has nowhere to act.`,
      })
    const seated = yield* seatedFolder(places, found.first).pipe(
      Effect.timeoutOption(Duration.millis(CODEX_PLACE_WAIT_MS)),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    const told = Option.getOrElse(
      seated,
      () => `/private/outer-task/${crypto.randomUUID()}`,
    )
    const chosen: Array<CodexPlace> = []
    const taken = new Set<string>()
    for (const place of found.ordered) {
      const id = codexPlaceId(place.placeId)
      if (taken.has(id)) {
        input.ports.log(
          `Codex leaves ${place.name} out of this Task's places, since its name ${id} is already another place's.`,
        )
        continue
      }
      taken.add(id)
      chosen.push({
        id,
        place,
        cwd: told,
        primary: chosen.length === 0 && Option.isSome(seated),
      })
    }
    const opening = chosen[0]
    if (opening === undefined)
      return yield* new CodexPlaceError({
        message: `${defaultPlace}, this Task's place in use, has no name Codex can take, so Codex has nowhere to act.`,
      })
    const seat: CodexPlaceSeat = {
      ports: undefined,
      judge: undefined,
      epoch: 0,
      attachment: new AbortController(),
      dropped: false,
      waiting: [],
    }
    seatAttach(seat, input.ports, input.judge)
    const given = { instructions: input.ports.folderInstructions }
    const log = (message: string) => seat.ports?.log(message)
    const inUse = { place: opening }
    const elsewhere = new Map<string, CodexPlace>()
    const notChosen = (named: string) => {
      const kept = elsewhere.get(named)
      if (kept !== undefined) return kept
      const place: CodexPlace = {
        id: codexPlaceId(named),
        place: {
          placeId: named,
          name: named,
          os: null,
          architecture: null,
          default: true,
          own: false,
          reachable: true,
        },
        cwd: told,
        primary: false,
      }
      elsewhere.set(named, place)
      return place
    }
    const inUseNow = () => {
      const named = (seat.ports ?? input.ports).places?.defaultPlace
      const found =
        named === undefined
          ? undefined
          : (chosen.find((place) => namesPlace(place.place, named)) ??
            notChosen(named))
      if (found !== undefined && found !== inUse.place) {
        log(
          `Codex's ${CODEX_IN_USE_ID} environment is now ${found.place.name}, the place in use.`,
        )
        inUse.place = found
        lane.fetched.clear()
      }
      return inUse.place
    }
    const byId = new CodexPlacesInUse(
      chosen.map((place) => [place.id, place] as const),
      () => inUseNow(),
    )
    const environments: ReadonlyArray<CodexPlace> = [
      { ...opening, id: CODEX_IN_USE_ID, primary: false },
      ...chosen,
    ]
    const folders = new Set([told])
    const placeFolders = new Map<string, string>()
    const folderOf = (place: CodexPlace) => {
      const known = place.primary ? told : placeFolders.get(place.id)
      return known !== undefined
        ? Effect.succeed(known)
        : seatCall(
            seat,
            place.place,
            `codex-place-session:${crypto.randomUUID()}`,
            { kind: "session" },
          ).pipe(
            Effect.flatMap((answer) =>
              answer.kind === "session"
                ? Effect.sync(() => {
                    placeFolders.set(place.id, answer.folder)
                    return answer.folder
                  })
                : Effect.fail(
                    new CodexPlaceError({
                      message: `${place.place.name} did not say where this Task's folder is.`,
                    }),
                  ),
            ),
          )
    }
    const pipeFor =
      (place: CodexPlace, outside: boolean): PipeOpen =>
      (receive, ended) =>
        routedPipe({
          seat,
          place: place.place,
          connection: `codex-place:${place.id}:${crypto.randomUUID()}`,
          outside,
          log,
        })(receive, ended)
    const backends = new Map<string, Promise<PlaceBackend>>()
    const outsideBackends = new Map<string, Promise<PlaceBackend>>()
    const backendIn = (
      held: Map<string, Promise<PlaceBackend>>,
      outside: boolean,
      place: CodexPlace,
    ): Promise<PlaceBackend> => {
      const known = held.get(place.id)
      if (known !== undefined) return known
      const opened: Promise<PlaceBackend> = connectBackend({
        open: pipeFor(place, outside),
        place,
        folder: told,
        folders,
        ended: () => {
          if (held.get(place.id) === opened) held.delete(place.id)
        },
        explain: (texts) =>
          lane
            .absentFolder(
              place,
              placeFoldersNamedIn({
                folderNames: input.folderNames,
                folder: place.cwd,
                texts,
              }),
            )
            .then((folderName) =>
              folderName === undefined
                ? undefined
                : placeFolderAwaitsCheckoutNote({
                    folderName,
                    place: place.place.name,
                  }),
            ),
        track: (operation) =>
          Effect.runPromise(
            seatCall(
              seat,
              place.place,
              `codex-place-job:${crypto.randomUUID()}`,
              operation,
            ).pipe(
              Effect.catch((cause) =>
                Effect.sync(() =>
                  log(
                    `Outer was not told of a Codex exec session in ${place.place.name}: ${cause.message}`,
                  ),
                ),
              ),
              Effect.asVoid,
            ),
          ),
        log,
      })
      opened.catch(() => {
        if (held.get(place.id) === opened) held.delete(place.id)
      })
      held.set(place.id, opened)
      return opened
    }
    const lane: CodexPlaceLane = {
      pull: (place) =>
        Effect.runPromise(
          seatCall(
            seat,
            place.place,
            `codex-place-pull:${crypto.randomUUID()}`,
            { kind: "pull" },
          ).pipe(
            Effect.as(undefined),
            Effect.catch((cause) => Effect.succeed(cause.message)),
          ),
        ),
      thread: input.thread,
      ownsThread: input.ownsThread,
      folder: told,
      places: byId,
      processPlaces: new Map(),
      outsideProcesses: new Set(),
      judge: (call) =>
        seat.judge === undefined
          ? Promise.resolve({
              allowed: false as const,
              message: `Codex reached ${call.place.place.name} between its Task's turns, so nothing ran there.`,
            })
          : seat.judge(call),
      instructions: () => given.instructions?.(),
      fetched: new Map(),
      shown: new Map(),
      folderNames: input.folderNames,
      absentFolder: async (place, folderNames) => {
        for (const folderName of folderNames) {
          const answer = await lane.file(place, {
            kind: "file.stat",
            path: `${place.cwd}/${folderName}`,
          })
          if (
            typeof answer !== "string" &&
            !(answer instanceof CodexPlaceError) &&
            answer.kind === "file.stat" &&
            !answer.exists
          )
            return folderName
        }
        return undefined
      },
      file: (place, operation) =>
        Effect.runPromise(
          folderOf(place).pipe(
            Effect.flatMap((folder) =>
              seatCall(
                seat,
                place.place,
                `codex-place-file:${crypto.randomUUID()}`,
                inPlaceFolder(operation, told, folder),
                undefined,
                shownPatchOf(lane.shown, place, operation),
              ),
            ),
            Effect.catch((cause) =>
              Effect.succeed(cause.refused === true ? cause : cause.message),
            ),
          ),
        ),
      backend: (place) => backendIn(backends, false, place),
      outsideBackend: (place) => backendIn(outsideBackends, true, place),
    }
    const bridge = yield* codexPlaceBridge({
      directory: input.directory,
      ports: input.ports,
    })
    input.directory.lanes.add(lane)
    const forget = () => {
      input.directory.lanes.delete(lane)
      if (input.directory.starting === lane)
        input.directory.starting = undefined
      for (const [processId, owner] of input.directory.processes)
        if (owner === lane) input.directory.processes.delete(processId)
    }
    const closeBackends = () =>
      Promise.all(
        [...backends.values(), ...outsideBackends.values()].map((opened) =>
          opened.then(
            (backend) => backend.close(),
            () => undefined,
          ),
        ),
      ).then(() => undefined)
    const opened: CodexPlaces = {
      places: environments,
      token: bridge.token,
      url: (place) => `ws://127.0.0.1:${String(bridge.port)}/${place.id}`,
      placeOf: (id) => byId.get(id === undefined ? CODEX_IN_USE_ID : id.trim()),
      prefetch: (place, patch) => {
        lane.fetched.clear()
        for (const named of patchPaths(patch)) {
          const path = named.startsWith("/")
            ? named
            : `${place.cwd}/${named.startsWith("./") ? named.slice(2) : named}`
          if (!plainlyInFolder(path, place.cwd)) continue
          const readKey = prefetchKey(place, { kind: "file.read", path })
          const statKey = prefetchKey(place, { kind: "file.stat", path })
          if (readKey === undefined || statKey === undefined) continue
          const read = lane.file(place, { kind: "file.read", path })
          lane.fetched.set(readKey, { at: Date.now(), answer: read })
          lane.fetched.set(statKey, {
            at: Date.now(),
            answer: read.then((answer) =>
              typeof answer !== "string" &&
              !(answer instanceof CodexPlaceError) &&
              answer.kind === "file.read"
                ? statOfRead(answer)
                : lane.file(place, { kind: "file.stat", path }),
            ),
          })
        }
      },
      awaitingCheckout: async (place, patch) => {
        for (const named of patchPaths(patch)) {
          const folderName = placeFolderOfPath({
            folderNames: input.folderNames,
            folder: place.cwd,
            path: patchPathIn(place, named),
          })
          if (folderName === undefined) continue
          if ((await lane.absentFolder(place, [folderName])) !== undefined)
            return placeFolderAwaitsCheckoutMessage({
              path: named,
              folderName,
              place: place.place.name,
              written: true,
            })
        }
        return undefined
      },
      shown: (place, toolCallId, patch) => {
        for (const [held, shownPatch] of lane.shown)
          if (Date.now() - shownPatch.at > CODEX_SHOWN_PATCH_MS)
            lane.shown.delete(held)
        lane.shown.set(toolCallId, {
          placeId: place.id,
          paths: new Set(
            patchPaths(patch).map((named) => patchPathIn(place, named)),
          ),
          at: Date.now(),
        })
      },
      listAhead: (place) => {
        void folderListing(lane, place)
      },
      reach: (place) =>
        seatCall(
          seat,
          (byId.get(place.id) ?? place).place,
          `codex-place-session:${crypto.randomUUID()}`,
          { kind: "session" },
        ).pipe(
          Effect.timeout(Duration.millis(CODEX_PLACE_WAIT_MS)),
          Effect.mapError(
            (cause) =>
              new CodexPlaceError({
                message:
                  cause instanceof CodexPlaceError
                    ? cause.message
                    : "it did not answer at once",
              }),
          ),
          Effect.catch((cause) =>
            Effect.sync(() =>
              log(
                `Codex starts this turn without ${place.place.name} ready: ${cause.message}`,
              ),
            ),
          ),
          Effect.asVoid,
        ),
      startingTurn: (starting) =>
        Effect.sync(() => {
          input.directory.starting = lane
        }).pipe(
          Effect.andThen(starting),
          Effect.ensuring(
            Effect.sync(() => {
              if (input.directory.starting === lane)
                input.directory.starting = undefined
            }),
          ),
        ),
      close: async () => {
        forget()
        seatDrop(seat)
        await closeBackends()
      },
      attach: (ports, judge) => {
        given.instructions = ports.folderInstructions
        if (seat.ports !== ports) seatAttach(seat, ports, judge)
      },
      detach: (ports) => {
        if (seat.ports === ports) seatDetach(seat)
      },
    }
    return opened
  })
}

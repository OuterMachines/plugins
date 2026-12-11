import { homedir } from "node:os"
import {
  PLACE_KEPT_OUTPUT_MAX_BYTES,
  placeFolderAwaitsCheckout,
  placeOutputFollowing,
} from "@outer/gate/contracts/place-call"
import { NodeFileSystem } from "@effect/platform-node"
import {
  type ExecutorPlaces,
  hostedPlaceDescription,
} from "@outer/processor/executor"
import { PI_PLACE_PROPERTY } from "#pi/pi-native-tools"
import type { PlaceAnswer, PlaceOperation } from "@outer/services/place"
import {
  type BashOperations,
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type EditOperations,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent"
import {
  Clock,
  Data,
  Duration,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
} from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Base64 from "effect/encoding/Base64"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"

export const PI_PLACE_TOOL_NAMES: ReadonlyArray<string> = [
  "read",
  "bash",
  "edit",
  "write",
]

const PLACE_OUTPUT_WAIT_MS = 25_000
const SHARED_SIGNAL_NUMBERS = new Map<string, number>([
  ["SIGHUP", 1],
  ["SIGINT", 2],
  ["SIGQUIT", 3],
  ["SIGILL", 4],
  ["SIGTRAP", 5],
  ["SIGABRT", 6],
  ["SIGFPE", 8],
  ["SIGKILL", 9],
  ["SIGSEGV", 11],
  ["SIGPIPE", 13],
  ["SIGALRM", 14],
  ["SIGTERM", 15],
])

const signalExitCode = (signal: string) => {
  const shared = SHARED_SIGNAL_NUMBERS.get(signal)
  if (shared !== undefined) return 128 + shared
  const numbered = /^SIG([0-9]{1,3})$/u.exec(signal)
  return numbered === null ? null : 128 + Number(numbered[1])
}
const PLACE_READ_CHUNK_BYTES = 1024 * 1024
const IMAGE_SNIFF_BYTES = 4100
const PLACE_ROOT = "/__outer_place__"

const PI_PLACE_ENVIRONMENT_VARIABLES = [
  "PI_SESSION_ID",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
]

class PlaceRefusal extends Data.TaggedError("PlaceRefusal")<{
  readonly message: string
  readonly aborted?: true
}> {}

const PlaceArgumentSchema = Schema.Struct({
  place: Schema.optional(Schema.String),
})
const decodePlaceArgument = Schema.decodeUnknownOption(PlaceArgumentSchema)

export function placeArgumentOf(
  input: Schema.Schema.Type<typeof Schema.Unknown>,
): string | undefined {
  return Option.match(decodePlaceArgument(input), {
    onNone: () => undefined,
    onSome: (decoded) =>
      decoded.place === undefined || decoded.place.length === 0
        ? undefined
        : decoded.place,
  })
}

function reasonOf(cause: Schema.Schema.Type<typeof Schema.Unknown>) {
  return cause instanceof Error ? cause.message : String(cause)
}

export const PI_NO_PLACE =
  "This Task's place runs no command and holds no files, so Pi's tools have nowhere to act and nothing ran."

export function makePiPlaces(places: ExecutorPlaces | undefined) {
  const call = (input: {
    readonly placeId: string
    readonly toolCallId: string
    readonly toolName: string
    readonly operation: PlaceOperation
    readonly signal?: AbortSignal
  }): Effect.Effect<PlaceAnswer, PlaceRefusal> =>
    Effect.gen(function* () {
      if (places === undefined)
        return yield* new PlaceRefusal({
          message: `Pi's tools cannot reach the ${input.placeId} place from here, so nothing ran.`,
        })
      const result = yield* Effect.tryPromise({
        try: () =>
          places.call(
            {
              placeId: input.placeId,
              toolCallId: input.toolCallId,
              toolName: input.toolName,
              operation: input.operation,
            },
            input.signal === undefined ? undefined : { signal: input.signal },
          ),
        catch: (cause) =>
          input.signal?.aborted === true
            ? new PlaceRefusal({ message: "aborted", aborted: true })
            : new PlaceRefusal({
                message: `interrupted: the call to ${input.placeId} was cut off before its answer came back, so it may have run there; it is not run again. ${reasonOf(cause)}`,
              }),
      })
      if (result.ok) return result.answer
      return yield* new PlaceRefusal({ message: result.message })
    })

  const target = (place: string | undefined) => place ?? places?.defaultPlace

  const folders = new Map<string, string>()
  let folderAsks = 0
  const folderIn = (
    placeId: string,
    toolCallId: string,
    signal?: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const known = folders.get(placeId)
      if (known !== undefined) return known
      folderAsks += 1
      const answer = yield* call({
        placeId,
        toolCallId: `${toolCallId}:${folderAsks}`,
        toolName: "session",
        operation: { kind: "session" },
        ...(signal === undefined ? {} : { signal }),
      })
      if (!answeredAs(answer, "session")) return undefined
      folders.set(placeId, answer.folder)
      return answer.folder
    })
  const folder = (toolCallId: string) => {
    const placeId = places?.defaultPlace
    return placeId === undefined
      ? Effect.succeed(undefined)
      : folderIn(placeId, toolCallId)
  }

  const verifyTmpRegularFile = (local: string) =>
    Effect.tryPromise({
      try: async () => {
        const os = await import("node:os")
        const fsp = await import("node:fs/promises")
        const nodePath = await import("node:path")
        const tmpReal = await fsp.realpath(os.tmpdir())
        const stat = await fsp.lstat(local)
        if (!stat.isFile() || stat.isSymbolicLink()) return undefined
        const fileReal = await fsp.realpath(local)
        if (nodePath.dirname(fileReal) !== tmpReal) return undefined
        return { path: fileReal, size: stat.size }
      },
      catch: () => new Error("invalid temp file"),
    }).pipe(Effect.orElseSucceed(() => undefined))

  const readBoundedTmpFile = (
    filePath: string,
    size: number,
    maxBytes: number,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const fsp = await import("node:fs/promises")
        const fsConstants = (await import("node:fs")).constants
        const handle = await fsp.open(
          filePath,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        )
        try {
          const readLen = Math.min(size, maxBytes)
          const start = Math.max(0, size - readLen)
          const buf = Buffer.alloc(readLen)
          let got = 0
          while (got < readLen) {
            const res = await handle.read(buf, got, readLen - got, start + got)
            if (res.bytesRead <= 0) break
            got += res.bytesRead
          }
          return new Uint8Array(buf.buffer, buf.byteOffset, got)
        } finally {
          await handle.close()
        }
      },
      catch: () => new Error("failed to read bounded temp file"),
    })

  const keptInPlace = (input: {
    readonly toolCallId: string
    readonly local: string
  }) =>
    Effect.gen(function* () {
      const placeId = places?.defaultPlace
      if (placeId === undefined) return undefined
      const placeFolder = yield* folder(input.toolCallId)
      if (placeFolder === undefined) return undefined
      const verified = yield* verifyTmpRegularFile(input.local)
      if (verified === undefined) return undefined
      const fileSystem = yield* FileSystem.FileSystem
      const bytes = yield* readBoundedTmpFile(
        verified.path,
        verified.size,
        PLACE_FULL_OUTPUT_MAX_BYTES,
      )
      const digest = yield* (yield* Crypto.Crypto).digest("SHA-256", bytes)
      const extension = verified.path.match(/\.[a-z0-9]{1,8}$/u)?.[0] ?? ""
      const placed = `${placeFolder}/${PLACE_TOOL_FILES_FOLDER}/${Hex.encode(digest)}${extension}`
      yield* call({
        placeId,
        toolCallId: `${input.toolCallId}:tool-file`,
        toolName: "write",
        operation: {
          kind: "file.write",
          path: placed,
          content: Base64.encode(bytes),
        },
      })
      yield* fileSystem.remove(verified.path, { force: true })
      return placed
    }).pipe(
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    )

  const contentInPlace = <Part extends PiToolPart>(
    toolCallId: string,
    content: ReadonlyArray<Part>,
  ) =>
    Effect.gen(function* () {
      if (places?.defaultPlace === undefined) return undefined
      const locals = [
        ...new Set(
          content.flatMap((part) =>
            part.type === "text"
              ? [...part.text.matchAll(LOCAL_CODEMODE_FILE)].map(
                  (found) => found[0],
                )
              : [],
          ),
        ),
      ]
      if (locals.length === 0) return undefined
      const moved = new Map<string, string>()
      for (const local of locals) {
        const placed = yield* keptInPlace({ toolCallId, local })
        if (placed !== undefined) moved.set(local, placed)
      }
      if (moved.size === 0) return undefined
      return content.map((part) =>
        part.type === "text"
          ? {
              ...part,
              text: [...moved].reduce(
                (text, [local, placed]) => text.replaceAll(local, placed),
                part.text,
              ),
            }
          : part,
      )
    })

  return {
    call,
    target,
    folder,
    folderIn,
    knownFolder: (placeId: string) => folders.get(placeId),
    forgetFolder: (placeId: string) => {
      folders.delete(placeId)
    },
    clearFolders: () => {
      folders.clear()
    },
    contentInPlace,
  }
}

export type PiPlaces = ReturnType<typeof makePiPlaces>

function failed(message: string, code?: string) {
  return code === undefined
    ? new Error(message)
    : Object.assign(new Error(message), { code })
}

function runForPi<A>(effect: Effect.Effect<A, PlaceRefusal | Error>) {
  return Effect.runPromise(Effect.result(effect)).then((result) => {
    if (Result.isSuccess(result)) return result.success
    throw result.failure
  })
}

function answeredAs<K extends PlaceAnswer["kind"]>(
  answer: PlaceAnswer,
  kind: K,
): answer is Extract<PlaceAnswer, { readonly kind: K }> {
  return answer.kind === kind
}

function answerOf<K extends PlaceAnswer["kind"]>(
  answer: PlaceAnswer,
  kind: K,
  placeId: string,
): Effect.Effect<Extract<PlaceAnswer, { readonly kind: K }>, PlaceRefusal> {
  if (answeredAs(answer, kind)) return Effect.succeed(answer)
  return Effect.fail(
    new PlaceRefusal({
      message: `${placeId} answered a ${kind} with ${answer.kind}.`,
    }),
  )
}

function bytesOf(content: string) {
  return Base64.decode(content).pipe(Result.getOrElse(() => new Uint8Array()))
}

const NARROW_NO_BREAK_SPACE = "\u202F"

function nameVariants(path: string) {
  const amPm = path.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`)
  const nfd = path.normalize("NFD")
  const curly = path.replace(/'/g, "\u2019")
  const nfdCurly = nfd.replace(/'/g, "\u2019")
  return [amPm, nfd, curly, nfdCurly].filter(
    (variant, index, all) => variant !== path && all.indexOf(variant) === index,
  )
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function startsWithBytes(buffer: Uint8Array, bytes: ReadonlyArray<number>) {
  return (
    buffer.length >= bytes.length &&
    bytes.every((byte, index) => buffer[index] === byte)
  )
}

function startsWithAscii(buffer: Uint8Array, offset: number, text: string) {
  if (buffer.length < offset + text.length) return false
  for (let index = 0; index < text.length; index += 1)
    if (buffer[offset + index] !== text.charCodeAt(index)) return false
  return true
}

function uint16LE(buffer: Uint8Array, offset: number) {
  return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8)
}

function uint32BE(buffer: Uint8Array, offset: number) {
  return (
    (buffer[offset] ?? 0) * 0x1000000 +
    ((buffer[offset + 1] ?? 0) << 16) +
    ((buffer[offset + 2] ?? 0) << 8) +
    (buffer[offset + 3] ?? 0)
  )
}

function uint32LE(buffer: Uint8Array, offset: number) {
  return (
    (buffer[offset] ?? 0) +
    ((buffer[offset + 1] ?? 0) << 8) +
    ((buffer[offset + 2] ?? 0) << 16) +
    (buffer[offset + 3] ?? 0) * 0x1000000
  )
}

function animatedPng(buffer: Uint8Array) {
  let offset = PNG_SIGNATURE.length
  while (offset + 8 <= buffer.length) {
    const length = uint32BE(buffer, offset)
    if (startsWithAscii(buffer, offset + 4, "acTL")) return true
    if (startsWithAscii(buffer, offset + 4, "IDAT")) return false
    const next = offset + 8 + length + 4
    if (next <= offset || next > buffer.length) return false
    offset = next
  }
  return false
}

function bitmap(buffer: Uint8Array) {
  if (buffer.length < 26) return false
  const declared = uint32LE(buffer, 2)
  const pixels = uint32LE(buffer, 10)
  const header = uint32LE(buffer, 14)
  if (declared !== 0 && declared < 26) return false
  if (pixels < 14 + header) return false
  if (declared !== 0 && pixels >= declared) return false
  const planesAt = header === 12 ? 22 : 26
  if (header !== 12 && (header < 40 || header > 124 || buffer.length < 30))
    return false
  return (
    uint16LE(buffer, planesAt) === 1 &&
    [1, 4, 8, 16, 24, 32].includes(uint16LE(buffer, planesAt + 2))
  )
}

function imageMimeTypeOf(buffer: Uint8Array) {
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff]))
    return buffer[3] === 0xf7 ? null : "image/jpeg"
  if (startsWithBytes(buffer, PNG_SIGNATURE))
    return buffer.length >= 16 &&
      uint32BE(buffer, PNG_SIGNATURE.length) === 13 &&
      startsWithAscii(buffer, 12, "IHDR") &&
      !animatedPng(buffer)
      ? "image/png"
      : null
  if (
    startsWithAscii(buffer, 0, "GIF87a") ||
    startsWithAscii(buffer, 0, "GIF89a")
  )
    return "image/gif"
  if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP"))
    return "image/webp"
  if (startsWithAscii(buffer, 0, "BM") && bitmap(buffer)) return "image/bmp"
  return null
}

type PlaceCall = {
  readonly places: PiPlaces
  readonly placeId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly signal: AbortSignal | undefined
  readonly fromHome: boolean
}

function placeRoot(placeId: string) {
  return `${PLACE_ROOT}/${encodeURIComponent(placeId)}`
}

function inPlace(call: PlaceCall, absolutePath: string) {
  const root = placeRoot(call.placeId)
  const home = homedir()
  const relativeTo = (base: string) =>
    absolutePath === base
      ? "."
      : absolutePath.startsWith(`${base}/`)
        ? absolutePath.slice(base.length + 1)
        : undefined
  return (
    relativeTo(root) ??
    (call.fromHome ? relativeTo(home) : undefined) ??
    absolutePath
  )
}

function operate<K extends PlaceAnswer["kind"]>(
  call: PlaceCall,
  operation: PlaceOperation & { readonly kind: K },
  signal?: AbortSignal,
) {
  return call.places
    .call({
      placeId: call.placeId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      operation,
      signal,
    })
    .pipe(
      Effect.flatMap((answer) =>
        answerOf(answer, operation.kind, call.placeId),
      ),
    )
}

function statIn(call: PlaceCall, path: string) {
  return operate(call, { kind: "file.stat", path }, call.signal)
}

function readIn(
  call: PlaceCall,
  path: string,
  range?: { readonly offset: number; readonly length: number },
) {
  return operate(
    call,
    range === undefined
      ? { kind: "file.read", path }
      : { kind: "file.read", path, offset: range.offset, length: range.length },
    call.signal,
  ).pipe(
    Effect.map((answer) => ({
      bytes: bytesOf(answer.content),
      size: answer.size,
    })),
  )
}

function writeInPlace(call: PlaceCall, path: string, content: string) {
  return operate(
    call,
    {
      kind: "file.write",
      path,
      content: Base64.encode(new TextEncoder().encode(content)),
    },
    call.signal,
  )
}

function missing(path: string, syscall: string) {
  return failed(
    `ENOENT: no such file or directory, ${syscall} '${path}'`,
    "ENOENT",
  )
}

type PlaceReadHeld = {
  readonly bytes: Uint8Array
  readonly size: number
}

function readWhole(
  held: PlaceReadHeld | undefined,
  call: PlaceCall,
  path: string,
) {
  return held !== undefined && held.bytes.byteLength === held.size
    ? Effect.succeed(held)
    : readIn(call, path)
}

function readFirst(call: PlaceCall, path: string) {
  return readIn(call, path, { offset: 0, length: PLACE_READ_CHUNK_BYTES }).pipe(
    Effect.map(Option.some),
    Effect.catch((failure) =>
      placeFolderAwaitsCheckout(failure.message)
        ? Effect.fail(failed(failure.message.replace(/\.$/u, "")))
        : Effect.succeed(Option.none<PlaceReadHeld>()),
    ),
  )
}

function placeReadOperations(call: PlaceCall): ReadOperations {
  const found = new Map<string, string>()
  const held = new Map<string, PlaceReadHeld>()
  const located = (absolutePath: string) =>
    found.get(absolutePath) ?? inPlace(call, absolutePath)
  return {
    access: (absolutePath) =>
      runForPi(
        Effect.gen(function* () {
          const path = inPlace(call, absolutePath)
          let existing: string | undefined
          for (const candidate of [path, ...nameVariants(path)]) {
            if (existing !== undefined) break
            const read = yield* readFirst(call, candidate)
            if (Option.isSome(read)) {
              existing = candidate
              held.set(candidate, read.value)
            } else if ((yield* statIn(call, candidate)).exists)
              existing = candidate
          }
          if (existing === undefined)
            yield* Effect.fail(missing(path, "access"))
          else found.set(absolutePath, existing)
        }),
      ),
    readFile: (absolutePath) =>
      runForPi(
        readWhole(
          held.get(located(absolutePath)),
          call,
          located(absolutePath),
        ).pipe(Effect.map(({ bytes }) => Buffer.from(bytes))),
      ),
    detectImageMimeType: (absolutePath) => {
      const kept = held.get(located(absolutePath))
      return runForPi(
        kept !== undefined
          ? Effect.succeed(
              imageMimeTypeOf(kept.bytes.subarray(0, IMAGE_SNIFF_BYTES)),
            )
          : readIn(call, located(absolutePath), {
              offset: 0,
              length: IMAGE_SNIFF_BYTES,
            }).pipe(Effect.map(({ bytes }) => imageMimeTypeOf(bytes))),
      )
    },
    createReadStream: (absolutePath, options) => {
      const path = located(absolutePath)
      const kept = held.get(path)
      return (async function* () {
        if (kept !== undefined && kept.bytes.byteLength === kept.size) {
          if (kept.size > 0) yield kept.bytes
          return
        }
        let offset = 0
        while (options.signal?.aborted !== true) {
          const chunk = await runForPi(
            readIn(call, path, { offset, length: PLACE_READ_CHUNK_BYTES }),
          )
          if (chunk.bytes.byteLength > 0) yield chunk.bytes
          offset += chunk.bytes.byteLength
          if (chunk.bytes.byteLength === 0 || offset >= chunk.size) return
        }
      })()
    },
  }
}

function placeEditOperations(call: PlaceCall): EditOperations {
  const held = new Map<string, PlaceReadHeld>()
  return {
    access: (absolutePath) =>
      runForPi(
        Effect.gen(function* () {
          const path = inPlace(call, absolutePath)
          const read = yield* readFirst(call, path)
          if (Option.isSome(read)) {
            held.set(path, read.value)
            return
          }
          const stat = yield* statIn(call, path)
          if (!stat.exists) yield* Effect.fail(missing(path, "access"))
          else if (stat.type === "directory")
            yield* Effect.fail(
              failed(
                `EISDIR: illegal operation on a directory, access '${path}'`,
                "EISDIR",
              ),
            )
        }),
      ),
    readFile: (absolutePath) => {
      const path = inPlace(call, absolutePath)
      const kept = held.get(path)
      held.delete(path)
      return runForPi(
        readWhole(kept, call, path).pipe(
          Effect.map(({ bytes }) => Buffer.from(bytes)),
        ),
      )
    },
    writeFile: (absolutePath, content) =>
      runForPi(
        writeInPlace(call, inPlace(call, absolutePath), content).pipe(
          Effect.asVoid,
        ),
      ),
  }
}

function placeWriteOperations(call: PlaceCall): WriteOperations {
  return {
    writeFile: (absolutePath, content) =>
      runForPi(
        writeInPlace(call, inPlace(call, absolutePath), content).pipe(
          Effect.asVoid,
        ),
      ),
    mkdir: () => Promise.resolve(),
  }
}

function placeEnvironment(
  environment: Readonly<Record<string, string | undefined>> | undefined,
) {
  return Object.fromEntries(
    PI_PLACE_ENVIRONMENT_VARIABLES.flatMap((name) => {
      const value = environment?.[name]
      return value === undefined ? [] : [[name, value] as const]
    }),
  )
}

type KeptOutput = {
  path: string | undefined
  bytes: number
  newlines: number
  exact: boolean
}

const makeKeptOutput = (): KeptOutput => ({
  path: undefined,
  bytes: 0,
  newlines: 0,
  exact: true,
})

const NEWLINE = 0x0a

function keptOutputFileOf(toolCallId: string) {
  return `pi-bash-${toolCallId.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}.log`
}

function countNewlines(bytes: Uint8Array) {
  let count = 0
  let at = bytes.indexOf(NEWLINE)
  while (at !== -1) {
    count += 1
    at = bytes.indexOf(NEWLINE, at + 1)
  }
  return count
}

const KEPT_OUTPUT_OUTSIDE_FOLDER =
  "Process output can only be kept inside the Task's own folder."

function placeBashOperations(
  call: PlaceCall,
  kept: KeptOutput,
): BashOperations {
  const stop = (processId: string) =>
    operate(call, { kind: "process.stop", processId }).pipe(Effect.ignore)
  return {
    exec: (command, _cwd, options) =>
      runForPi(
        Effect.gen(function* () {
          const startWithFolder = (placeFolder: string | undefined) => {
            kept.path =
              placeFolder === undefined
                ? undefined
                : `${placeFolder}/${PLACE_TOOL_FILES_FOLDER}/${keptOutputFileOf(call.toolCallId)}`
            return operate(
              call,
              {
                kind: "process.start",
                command,
                shell: "bash",
                stderr: "stdout",
                environment: placeEnvironment(options.env),
                ...(kept.path === undefined
                  ? {}
                  : {
                      keep: {
                        path: kept.path,
                        tailBytes: PLACE_FULL_OUTPUT_MAX_BYTES,
                        overBytes: DEFAULT_MAX_BYTES,
                        overNewlines: DEFAULT_MAX_LINES,
                      },
                    }),
              },
              options.signal,
            )
          }
          const hadCachedFolder =
            call.places.knownFolder(call.placeId) !== undefined
          const placeFolder = yield* call.places
            .folderIn(
              call.placeId,
              `${call.toolCallId}:full-output-folder`,
              options.signal,
            )
            .pipe(Effect.orElseSucceed(() => undefined))
          const started = yield* startWithFolder(placeFolder).pipe(
            Effect.catch((refusal) =>
              hadCachedFolder &&
              refusal.aborted !== true &&
              refusal.message === KEPT_OUTPUT_OUTSIDE_FOLDER
                ? Effect.gen(function* () {
                    call.places.forgetFolder(call.placeId)
                    const refreshedFolder = yield* call.places
                      .folderIn(
                        call.placeId,
                        `${call.toolCallId}:full-output-folder`,
                        options.signal,
                      )
                      .pipe(Effect.orElseSucceed(() => undefined))
                    if (refreshedFolder === placeFolder)
                      return yield* Effect.fail(refusal)
                    return yield* startWithFolder(refreshedFolder)
                  })
                : Effect.fail(refusal),
            ),
          )
          const processId = started.processId
          const deadline =
            options.timeout === undefined
              ? undefined
              : (yield* Clock.currentTimeMillis) + options.timeout * 1000
          let from = { stdout: 0, stderr: 0 }
          while (true) {
            if (options.signal?.aborted === true) {
              yield* stop(processId)
              return yield* Effect.fail(failed("aborted"))
            }
            const now = yield* Clock.currentTimeMillis
            const remaining =
              deadline === undefined ? PLACE_OUTPUT_WAIT_MS : deadline - now
            if (remaining <= 0) {
              yield* stop(processId)
              return yield* Effect.fail(failed(`timeout:${options.timeout}`))
            }
            const output = yield* operate(
              call,
              {
                kind: "process.output",
                processId,
                from,
                waitMs: Math.max(
                  1,
                  Math.min(PLACE_OUTPUT_WAIT_MS, Math.ceil(remaining)),
                ),
              },
              options.signal,
            ).pipe(
              Effect.catch((refusal) =>
                stop(processId).pipe(
                  Effect.andThen(
                    Effect.fail(
                      refusal.aborted === true ? failed("aborted") : refusal,
                    ),
                  ),
                ),
              ),
            )
            const following = placeOutputFollowing(from, output.output)
            if (!following.ok) {
              yield* stop(processId)
              return yield* Effect.fail(failed(following.reason))
            }
            for (const piece of output.output) {
              const bytes = bytesOf(piece.data)
              kept.bytes += bytes.byteLength
              kept.newlines += countNewlines(bytes)
              options.onData(
                Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
              )
            }
            if (output.notes !== undefined) {
              kept.exact = false
              options.onData(Buffer.from(output.notes))
            }
            from = following.reached
            if (output.exit !== null) {
              if (output.output.length > 0)
                Effect.runFork(
                  operate(call, {
                    kind: "process.output",
                    processId,
                    from,
                  }).pipe(Effect.ignore),
                )
              const signal = output.exit.signal
              const exitCode =
                output.exit.exitCode ??
                (signal === null ? null : signalExitCode(signal))
              if (exitCode === null && signal !== null) {
                kept.exact = false
                options.onData(Buffer.from(`\n(ended by ${signal})`))
              }
              return { exitCode }
            }
          }
        }),
      ),
  }
}

function placedContext(
  context: ExtensionToolContext,
  placeId: string,
): ExtensionToolContext {
  return Object.defineProperties<ExtensionToolContext>(Object.create(context), {
    cwd: { value: placeRoot(placeId), enumerable: true },
  })
}

function startsAtHome(path: string) {
  const stripped = path.startsWith("@") ? path.slice(1) : path
  return stripped === "~" || stripped.startsWith("~/")
}

const ReadInputSchema = Schema.Struct({
  path: Schema.String,
  offset: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  place: Schema.optional(Schema.String),
})
const BashInputSchema = Schema.Struct({
  command: Schema.String,
  timeout: Schema.optional(Schema.Number),
  place: Schema.optional(Schema.String),
})
const EditInputSchema = Schema.Struct({
  path: Schema.String,
  edits: Schema.Array(
    Schema.Struct({ oldText: Schema.String, newText: Schema.String }),
  ),
  place: Schema.optional(Schema.String),
})
const WriteInputSchema = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  place: Schema.optional(Schema.String),
})

function decoded<A>(
  decode: (
    input: Schema.Schema.Type<typeof Schema.Unknown>,
  ) => Option.Option<A>,
  params: Schema.Schema.Type<typeof Schema.Unknown>,
  toolName: string,
) {
  return Option.getOrThrowWith(decode(params), () =>
    failed(`Pi's ${toolName} was given arguments it cannot read.`),
  )
}

function withPlace<P extends { readonly properties: object }>(
  parameters: P,
  hostingPlaces: ReadonlyArray<string> | undefined,
) {
  return {
    ...parameters,
    properties: {
      ...parameters.properties,
      place: {
        ...PI_PLACE_PROPERTY,
        description: hostedPlaceDescription(
          PI_PLACE_PROPERTY.description,
          hostingPlaces,
        ),
      },
    },
  }
}

function placeOf(places: PiPlaces, named: string | undefined) {
  const place = places.target(named)
  if (place === undefined) throw failed(PI_NO_PLACE)
  return place
}

const SpilledSchema = Schema.Struct({ fullOutputPath: Schema.String })
const StructuredSpillSchema = Schema.Struct({
  full_output_path: Schema.String,
})

type PiToolPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

const PLACE_FULL_OUTPUT_MAX_BYTES = PLACE_KEPT_OUTPUT_MAX_BYTES
const PLACE_FULL_OUTPUT_WAIT_MS = 60_000
const LOCAL_FULL_OUTPUT = /\S*pi-bash-[0-9a-f]+\.log/
const LOCAL_CODEMODE_FILE = /\/\S*\/pi-codemode-[0-9a-f]+\.[a-z0-9]{1,8}/gu
const PLACE_TOOL_FILES_FOLDER = ".outer/files/tool-files"

function keptOutputInPlace(
  call: PlaceCall,
  kept: KeptOutput,
  signal: AbortSignal,
) {
  return Effect.gen(function* () {
    const path = kept.path
    if (path === undefined) return Option.none<string>()
    const at = { ...call, toolCallId: `${call.toolCallId}:kept-output` }
    const stat = yield* operate(at, { kind: "file.stat", path }, signal).pipe(
      Effect.option,
    )
    if (
      kept.exact &&
      Option.isSome(stat) &&
      stat.value.exists &&
      stat.value.size === Math.min(kept.bytes, PLACE_FULL_OUTPUT_MAX_BYTES)
    )
      return Option.some(path)
    if (Option.isSome(stat) && stat.value.exists)
      yield* operate(at, { kind: "file.remove", path }, signal).pipe(
        Effect.ignore,
      )
    return Option.none<string>()
  })
}

function keptOutputUnused(call: PlaceCall, kept: KeptOutput) {
  const path = kept.path
  if (
    path === undefined ||
    (kept.bytes <= DEFAULT_MAX_BYTES && kept.newlines < DEFAULT_MAX_LINES)
  )
    return Promise.resolve()
  return Effect.runPromise(
    operate(
      { ...call, toolCallId: `${call.toolCallId}:kept-output` },
      { kind: "file.remove", path },
      AbortSignal.timeout(PLACE_FULL_OUTPUT_WAIT_MS),
    ).pipe(Effect.ignore),
  )
}

function fullOutputInPlace(call: PlaceCall, local: string, kept: KeptOutput) {
  const bounded = AbortSignal.any([
    AbortSignal.timeout(PLACE_FULL_OUTPUT_WAIT_MS),
    ...(call.signal === undefined ? [] : [call.signal]),
  ])
  return Effect.gen(function* () {
    const verified = yield* Effect.tryPromise({
      try: async () => {
        const os = await import("node:os")
        const fsp = await import("node:fs/promises")
        const nodePath = await import("node:path")
        const tmpReal = await fsp.realpath(os.tmpdir())
        const stat = await fsp.lstat(local)
        if (!stat.isFile() || stat.isSymbolicLink()) return undefined
        const fileReal = await fsp.realpath(local)
        if (nodePath.dirname(fileReal) !== tmpReal) return undefined
        return { path: fileReal, size: stat.size }
      },
      catch: () => new Error("invalid temp output file"),
    }).pipe(Effect.orElseSucceed(() => undefined))
    if (verified === undefined) return Option.none<string>()
    const fileSystem = yield* FileSystem.FileSystem
    const inPlace = yield* keptOutputInPlace(call, kept, bounded)
    if (Option.isSome(inPlace)) {
      yield* fileSystem.remove(verified.path, { force: true })
      return inPlace
    }
    const tail = yield* Effect.tryPromise({
      try: async () => {
        const fsp = await import("node:fs/promises")
        const fsConstants = (await import("node:fs")).constants
        const handle = await fsp.open(
          verified.path,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        )
        try {
          const readLen = Math.min(verified.size, PLACE_FULL_OUTPUT_MAX_BYTES)
          const start = Math.max(0, verified.size - readLen)
          const buf = Buffer.alloc(readLen)
          let got = 0
          while (got < readLen) {
            const res = await handle.read(buf, got, readLen - got, start + got)
            if (res.bytesRead <= 0) break
            got += res.bytesRead
          }
          return new Uint8Array(buf.buffer, buf.byteOffset, got)
        } finally {
          await handle.close()
        }
      },
      catch: () => new Error("failed to read bounded temp output file"),
    })
    const placeFolder = yield* call.places.folderIn(
      call.placeId,
      `${call.toolCallId}:full-output-folder`,
      bounded,
    )
    if (placeFolder === undefined) return Option.none<string>()
    const placed = `${placeFolder}/${PLACE_TOOL_FILES_FOLDER}/${verified.path.slice(verified.path.lastIndexOf("/") + 1)}`
    yield* operate(
      { ...call, toolCallId: `${call.toolCallId}:full-output` },
      {
        kind: "file.write",
        path: placed,
        content: Base64.encode(tail),
      },
      bounded,
    ).pipe(
      Effect.ensuring(
        fileSystem.remove(verified.path, { force: true }).pipe(Effect.ignore),
      ),
    )
    return Option.some(placed)
  }).pipe(
    Effect.timeout(Duration.millis(PLACE_FULL_OUTPUT_WAIT_MS)),
    Effect.provide(NodeFileSystem.layer),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(Option.getOrUndefined),
    Effect.runPromise,
  )
}

async function withFullOutputInPlace<
  R extends {
    readonly content: ReadonlyArray<PiToolPart>
    readonly details: unknown
    readonly structuredContent?: unknown
  },
>(result: R, call: PlaceCall, kept: KeptOutput): Promise<R> {
  const spilled = Schema.decodeUnknownOption(SpilledSchema)(result.details)
  if (Option.isNone(spilled)) {
    await keptOutputUnused(call, kept)
    return result
  }
  const local = spilled.value.fullOutputPath
  const placed = await fullOutputInPlace(call, local, kept)
  const named = placed ?? fullOutputNotKept(call)
  const structured = Schema.decodeUnknownOption(StructuredSpillSchema, {
    onExcessProperty: "preserve",
  })(result.structuredContent)
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text"
        ? { ...part, text: part.text.replaceAll(local, named) }
        : part,
    ),
    details:
      placed === undefined ? {} : { ...spilled.value, fullOutputPath: placed },
    ...(Option.isSome(structured)
      ? {
          structuredContent: {
            ...structured.value,
            full_output_path: named,
          },
        }
      : {}),
  }
}

function fullOutputNotKept(call: PlaceCall) {
  return `(not kept: the full output could not be written into ${call.placeId})`
}

async function withFullOutputInPlaceError(
  cause: Schema.Schema.Type<typeof Schema.Unknown>,
  call: PlaceCall,
  kept: KeptOutput,
) {
  if (!(cause instanceof Error)) return cause
  const local = cause.message.match(LOCAL_FULL_OUTPUT)?.[0]
  if (local === undefined) {
    await keptOutputUnused(call, kept)
    return cause
  }
  const placed = await fullOutputInPlace(call, local, kept)
  return new Error(
    cause.message.replaceAll(local, placed ?? fullOutputNotKept(call)),
  )
}

export function piPlaceToolsExtension(input: {
  readonly cwd: string
  readonly places: PiPlaces
  readonly hostingPlaces?: ReadonlyArray<string>
}): ExtensionFactory {
  return (pi) => {
    const read = createReadToolDefinition(input.cwd)
    const bash = createBashToolDefinition(input.cwd)
    const edit = createEditToolDefinition(input.cwd)
    const write = createWriteToolDefinition(input.cwd)
    const prepareEdit = edit.prepareArguments
    const placeCall = (
      placeId: string,
      toolCallId: string,
      toolName: string,
      signal: AbortSignal | undefined,
      path?: string,
    ): PlaceCall => ({
      places: input.places,
      placeId,
      toolCallId,
      toolName,
      signal,
      fromHome: path !== undefined && startsAtHome(path),
    })
    pi.registerTool({
      name: read.name,
      label: read.label,
      description: read.description,
      promptSnippet: read.promptSnippet,
      promptGuidelines: read.promptGuidelines,
      parameters: withPlace(read.parameters, input.hostingPlaces),
      outputSchema: read.outputSchema,
      constrainedSampling: read.constrainedSampling,
      execute: async (toolCallId, params, signal, onUpdate, context) => {
        const { place: named, ...given } = decoded(
          Schema.decodeUnknownOption(ReadInputSchema),
          params,
          read.name,
        )
        const place = placeOf(input.places, named)
        const call = placeCall(place, toolCallId, read.name, signal, given.path)
        return createReadToolDefinition(placeRoot(place), {
          operations: placeReadOperations(call),
        }).execute(
          toolCallId,
          given,
          signal,
          onUpdate,
          placedContext(context, place),
        )
      },
    })
    pi.registerTool({
      name: bash.name,
      label: bash.label,
      description: bash.description,
      promptSnippet: bash.promptSnippet,
      promptGuidelines: bash.promptGuidelines,
      parameters: withPlace(bash.parameters, input.hostingPlaces),
      outputSchema: bash.outputSchema,
      constrainedSampling: bash.constrainedSampling,
      execute: async (toolCallId, params, signal, onUpdate, context) => {
        const { place: named, ...given } = decoded(
          Schema.decodeUnknownOption(BashInputSchema),
          params,
          bash.name,
        )
        const place = placeOf(input.places, named)
        const call = placeCall(place, toolCallId, bash.name, signal)
        const kept = makeKeptOutput()
        const placed = createBashToolDefinition(placeRoot(place), {
          operations: placeBashOperations(call, kept),
        })
        const result = await placed
          .execute(
            toolCallId,
            given,
            signal,
            onUpdate,
            placedContext(context, place),
          )
          .catch(async (cause: unknown) => {
            throw await withFullOutputInPlaceError(cause, call, kept)
          })
        return await withFullOutputInPlace(result, call, kept)
      },
    })
    pi.registerTool({
      name: edit.name,
      label: edit.label,
      description: edit.description,
      promptSnippet: edit.promptSnippet,
      promptGuidelines: edit.promptGuidelines,
      parameters: withPlace(edit.parameters, input.hostingPlaces),
      outputSchema: edit.outputSchema,
      constrainedSampling: edit.constrainedSampling,
      renderShell: edit.renderShell,
      ...(prepareEdit === undefined
        ? {}
        : {
            prepareArguments: (
              args: Schema.Schema.Type<typeof Schema.Unknown>,
            ) => {
              const place = placeArgumentOf(args)
              return place === undefined
                ? prepareEdit(args)
                : { ...prepareEdit(args), place }
            },
          }),
      execute: async (toolCallId, params, signal, onUpdate, context) => {
        const {
          place: named,
          path,
          edits,
        } = decoded(
          Schema.decodeUnknownOption(EditInputSchema),
          params,
          edit.name,
        )
        const place = placeOf(input.places, named)
        const given = {
          path,
          edits: edits.map((replace) => ({
            oldText: replace.oldText,
            newText: replace.newText,
          })),
        }
        return createEditToolDefinition(placeRoot(place), {
          operations: placeEditOperations(
            placeCall(place, toolCallId, edit.name, signal, given.path),
          ),
        }).execute(
          toolCallId,
          given,
          signal,
          onUpdate,
          placedContext(context, place),
        )
      },
    })
    pi.registerTool({
      name: write.name,
      label: write.label,
      description: write.description,
      promptSnippet: write.promptSnippet,
      promptGuidelines: write.promptGuidelines,
      parameters: withPlace(write.parameters, input.hostingPlaces),
      outputSchema: write.outputSchema,
      constrainedSampling: write.constrainedSampling,
      execute: async (toolCallId, params, signal, onUpdate, context) => {
        const { place: named, ...given } = decoded(
          Schema.decodeUnknownOption(WriteInputSchema),
          params,
          write.name,
        )
        const place = placeOf(input.places, named)
        return createWriteToolDefinition(placeRoot(place), {
          operations: placeWriteOperations(
            placeCall(place, toolCallId, write.name, signal, given.path),
          ),
        }).execute(
          toolCallId,
          given,
          signal,
          onUpdate,
          placedContext(context, place),
        )
      },
    })
  }
}

import type {
  CursorAnswer,
  CursorAsk,
  CursorFileAsk,
} from "#cursor/cursor-host-protocol"
import { placeOutputFollowing } from "@outer/gate/contracts/place-call"
import type { ExecutorPorts } from "@outer/processor/executor"
import type { PlaceAnswer, PlaceOperation } from "@outer/services/place"
import {
  Cause,
  Clock,
  Data,
  Effect,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Base64 from "effect/encoding/Base64"
import * as NodeCrypto from "@outer/utils/node-crypto"

const placesLayer = NodeCrypto.layer
const CURSOR_PLACE_WAIT_MS = 100

const CURSOR_NO_PLACE =
  "This Task's place runs no command and holds no files, so Cursor's tools have nowhere to act and nothing ran."
const PLACE_OUTPUT_WAIT_MS = 25_000
const PLACE_READ_CHUNK_BYTES = 1024 * 1024
const PLACE_CONCURRENCY = 16
const READ_RETRIES = 3
const READ_RETRY_SPACING = "200 millis"
const WALK_ENTRY_CAP = 20_000
const WALK_DEPTH_CAP = 32
const GREP_FILE_MAX_BYTES = 2 * 1024 * 1024
const BINARY_SNIFF_BYTES = 8_000
const SHELL_TIMEOUT_DEFAULT_MS = 120_000
const SHELL_TIMEOUT_MAX_MS = 1_800_000
const TOOL_OUTPUT_MAX_CHARACTERS = 200_000
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git"])
const EDIT_TOOL_TYPES: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "delete",
  "strReplace",
  "multiEdit",
])
const READ_TOOL_TYPES: ReadonlySet<string> = new Set([
  "read",
  "ls",
  "glob",
  "grep",
])

class FileFailure extends Data.TaggedError("FileFailure")<{
  readonly failure: "not_found" | "write_failed" | "invalid_pattern"
  readonly message: string
}> {}

const missing = () => new FileFailure({ failure: "not_found", message: "" })

type Listed = {
  readonly name: string
  readonly kind: "file" | "directory"
  readonly size: number | null
}

type Entry = {
  readonly path: string
  readonly kind: "file" | "directory"
  readonly size: number | null
}

type WalkOptions = {
  readonly maxDepth: number | null
  readonly excludes: ReadonlyArray<string> | null
}

const WALK_EVERYTHING: WalkOptions = { maxDepth: null, excludes: null }

type Tree = {
  readonly stat: (
    path: string,
  ) => Effect.Effect<"file" | "directory" | "missing", FileFailure>
  readonly children: (
    path: string,
  ) => Effect.Effect<ReadonlyArray<Listed>, FileFailure>
  readonly read: (
    path: string,
    limit?: number,
  ) => Effect.Effect<Uint8Array, FileFailure>
  readonly write: (
    path: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, FileFailure>
  readonly remove: (path: string) => Effect.Effect<void, FileFailure>
  readonly concurrency: number
}

const ToolCallUpdateSchema = Schema.Struct({
  type: Schema.Literals(["tool-call-started", "tool-call-completed"]),
  callId: Schema.String,
  toolCall: Schema.Struct({ type: Schema.String }),
})
const decodeToolCallUpdate = Schema.decodeUnknownOption(ToolCallUpdateSchema)

export function makeCursorToolCalls() {
  const running = new Map<string, string>()
  const used = new Set<string>()
  const fresh = Effect.gen(function* () {
    return `cursor-file-${yield* (yield* Crypto.Crypto).randomUUIDv4}`
  }).pipe(Effect.orDie)
  const newestOf = (types: ReadonlySet<string>) =>
    [...running].reverse().find(([, type]) => types.has(type))?.[0]
  return {
    observe: (update: Schema.Json) => {
      const call = Option.getOrUndefined(decodeToolCallUpdate(update))
      if (call === undefined) return
      if (call.type === "tool-call-started")
        running.set(call.callId, call.toolCall.type)
      else running.delete(call.callId)
    },
    forRead: Effect.gen(function* () {
      return newestOf(READ_TOOL_TYPES) ?? (yield* fresh)
    }),
    forChange: Effect.gen(function* () {
      const base = newestOf(EDIT_TOOL_TYPES) ?? (yield* fresh)
      let id = base
      for (let next = 2; used.has(id); next += 1) id = `${base}:${next}`
      used.add(id)
      return id
    }),
    unique: (base: string) => {
      let id = base
      for (let next = 2; used.has(id); next += 1) id = `${base}:${next}`
      used.add(id)
      return id
    },
  }
}

export type CursorToolCalls = ReturnType<typeof makeCursorToolCalls>

function utf8Text(bytes: Uint8Array) {
  return Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  )
}

function bytesOf(content: string) {
  return Result.getOrElse(Base64.decode(content), () => new Uint8Array())
}

function joined(base: string, name: string) {
  return base === "/" ? `/${name}` : `${base}/${name}`
}

function normalized(path: string) {
  const segments: Array<string> = []
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") segments.pop()
    else segments.push(segment)
  }
  return `/${segments.join("/")}`
}

function relativeTo(base: string, path: string) {
  return base === "/" ? path.slice(1) : path.slice(base.length + 1)
}

function globMatches(pattern: string, path: string) {
  return new Bun.Glob(pattern).match(path)
}

function excluded(
  excludes: ReadonlyArray<string> | null,
  root: string,
  path: string,
  name: string,
) {
  return (excludes ?? []).some((pattern) =>
    pattern.includes("/")
      ? globMatches(pattern, relativeTo(root, path))
      : globMatches(pattern, name),
  )
}

function walk(tree: Tree, root: string, options: WalkOptions) {
  return Effect.gen(function* () {
    const found: Array<Entry> = []
    let level: ReadonlyArray<string> = [root]
    for (let depth = 1; level.length > 0; depth += 1) {
      if (depth > WALK_DEPTH_CAP || found.length >= WALK_ENTRY_CAP) break
      const listed = yield* Effect.forEach(
        level,
        (folder) =>
          tree
            .children(folder)
            .pipe(Effect.map((children) => ({ folder, children }))),
        { concurrency: tree.concurrency },
      )
      const next: Array<string> = []
      for (const { folder, children } of listed)
        for (const child of children) {
          const path = joined(folder, child.name)
          if (excluded(options.excludes, root, path, child.name)) continue
          if (child.kind === "file") {
            found.push({ path, kind: "file", size: child.size })
            continue
          }
          if (SKIPPED_FOLDERS.has(child.name)) continue
          if (options.maxDepth !== null && depth >= options.maxDepth)
            found.push({ path, kind: "directory", size: null })
          else next.push(path)
        }
      level = next
    }
    return found.sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )
  })
}

function limited<A>(items: ReadonlyArray<A>, limit: number | null) {
  return limit === null ? items : items.slice(0, limit)
}

function compiled(pattern: string, caseInsensitive: boolean) {
  return Result.try({
    try: () => new RegExp(pattern, caseInsensitive ? "i" : ""),
    catch: () =>
      new FileFailure({
        failure: "invalid_pattern",
        message: `invalid grep pattern: ${pattern}`,
      }),
  })
}

function grepIn(
  tree: Tree,
  query: Extract<CursorFileAsk, { readonly method: "grep" }>,
) {
  return Effect.gen(function* () {
    const regex = yield* Effect.fromResult(
      compiled(query.pattern, query.caseInsensitive),
    )
    const root = normalized(query.path)
    const kind = yield* tree.stat(root)
    if (kind === "missing") return []
    const files =
      kind === "file"
        ? [{ path: root, kind: "file" as const, size: null }]
        : (yield* walk(tree, root, {
            maxDepth: null,
            excludes: query.excludes,
          })).filter(
            (entry) =>
              entry.kind === "file" &&
              (query.glob === null ||
                (query.glob.includes("/")
                  ? globMatches(query.glob, relativeTo(root, entry.path))
                  : globMatches(
                      query.glob,
                      entry.path.slice(entry.path.lastIndexOf("/") + 1),
                    ))),
          )
    const matches: Array<{
      readonly path: string
      readonly lineNumber: number
      readonly line: string
    }> = []
    const cap = query.maxResults
    for (let at = 0; at < files.length; at += tree.concurrency) {
      if (cap !== null && matches.length >= cap) break
      const batch = files.slice(at, at + tree.concurrency)
      const contents = yield* Effect.forEach(
        batch,
        (file) =>
          (file.size !== null && file.size > GREP_FILE_MAX_BYTES
            ? Effect.succeed(new Uint8Array())
            : tree.read(file.path, GREP_FILE_MAX_BYTES)
          ).pipe(
            Effect.map((bytes) => ({ path: file.path, bytes })),
            Effect.orElseSucceed(() => ({
              path: file.path,
              bytes: new Uint8Array(),
            })),
          ),
        { concurrency: tree.concurrency },
      )
      for (const { path, bytes } of contents) {
        if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue
        const lines = new TextDecoder().decode(bytes).split("\n")
        for (let index = 0; index < lines.length; index += 1) {
          const line = (lines[index] ?? "").replace(/\r$/u, "")
          regex.lastIndex = 0
          if (!regex.test(line)) continue
          matches.push({ path, lineNumber: index + 1, line })
          if (cap !== null && matches.length >= cap) break
        }
        if (cap !== null && matches.length >= cap) break
      }
    }
    return matches
  })
}

function answerFile(
  tree: Tree,
  file: CursorFileAsk,
): Effect.Effect<CursorAnswer, FileFailure> {
  return Effect.gen(function* () {
    switch (file.method) {
      case "stat":
        return { kind: "stat", info: yield* tree.stat(normalized(file.path)) }
      case "read": {
        const path = normalized(file.path)
        if ((yield* tree.stat(path)) !== "file") return yield* missing()
        const bytes = yield* tree.read(path)
        return Result.match(utf8Text(bytes), {
          onSuccess: (text): CursorAnswer => ({
            kind: "read",
            content: text,
            text: true,
          }),
          onFailure: (): CursorAnswer => ({
            kind: "read",
            content: Base64.encode(bytes),
            text: false,
          }),
        })
      }
      case "write":
        yield* tree.write(
          normalized(file.path),
          file.text
            ? new TextEncoder().encode(file.content)
            : bytesOf(file.content),
        )
        return { kind: "done" }
      case "delete": {
        const path = normalized(file.path)
        if ((yield* tree.stat(path)) !== "file") return yield* missing()
        yield* tree.remove(path)
        return { kind: "done" }
      }
      case "list": {
        const prefix = normalized(file.prefix)
        if ((yield* tree.stat(prefix)) !== "directory")
          return { kind: "entries", entries: [] }
        const entries = yield* walk(tree, prefix, {
          maxDepth: file.maxDepth,
          excludes: file.excludes,
        })
        return { kind: "entries", entries: [...limited(entries, file.limit)] }
      }
      case "glob": {
        const dir = normalized(file.dir)
        if ((yield* tree.stat(dir)) !== "directory")
          return { kind: "entries", entries: [] }
        const entries = (yield* walk(tree, dir, WALK_EVERYTHING)).filter(
          (entry) =>
            entry.kind === "file" &&
            globMatches(file.pattern, relativeTo(dir, entry.path)),
        )
        return { kind: "entries", entries: [...limited(entries, file.limit)] }
      }
      case "grep":
        return { kind: "matches", matches: yield* grepIn(tree, file) }
    }
    return file satisfies never
  })
}

class PlaceRefused extends Data.TaggedError("PlaceRefused")<{
  readonly message: string
  readonly code?: string
}> {}

type CursorPlacesInput = {
  readonly ports: ExecutorPorts
  readonly calls: CursorToolCalls
}

const ToolArgumentsSchema = Schema.Struct({
  command: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String),
  place: Schema.optional(Schema.String),
  working_directory: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  glob: Schema.optional(Schema.String),
  case_insensitive: Schema.optional(Schema.Boolean),
  timeout_ms: Schema.optional(Schema.Number),
})

function answeredAs<K extends PlaceAnswer["kind"]>(
  answer: PlaceAnswer,
  kind: K,
): answer is Extract<PlaceAnswer, { readonly kind: K }> {
  return answer.kind === kind
}

const PLACE_ID_PATTERN = /"placeId":"([^"\\]+)"/gu

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function capped(text: string) {
  return text.length <= TOOL_OUTPUT_MAX_CHARACTERS
    ? text
    : `[${text.length - TOOL_OUTPUT_MAX_CHARACTERS} earlier characters left out]\n${text.slice(-TOOL_OUTPUT_MAX_CHARACTERS)}`
}

function reasonOf(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function makeCursorPlaces(input: CursorPlacesInput) {
  const { ports, calls } = input

  const placeCall = (
    placeId: string,
    toolName: string,
    toolCallId: string,
    operation: PlaceOperation,
    signal?: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const places = ports.places
      if (places === undefined)
        return yield* new PlaceRefused({
          message: `Cursor cannot reach the ${placeId} place from here, so nothing ran.`,
        })
      const result = yield* Effect.tryPromise({
        try: () =>
          places.call(
            { placeId, toolCallId, toolName, operation },
            signal === undefined ? undefined : { signal },
          ),
        catch: (cause) =>
          new PlaceRefused({
            message: `interrupted: the call to ${placeId} was cut off before its answer came back, so it may have run there; it is not run again. ${reasonOf(cause)}`,
          }),
      })
      if (result.ok) return result.answer
      return yield* new PlaceRefused({
        message: result.message,
        code: result.code,
      })
    })

  const answered = <K extends PlaceAnswer["kind"]>(
    answer: PlaceAnswer,
    kind: K,
    placeId: string,
  ): Effect.Effect<Extract<PlaceAnswer, { readonly kind: K }>, PlaceRefused> =>
    answeredAs(answer, kind)
      ? Effect.succeed(answer)
      : Effect.fail(
          new PlaceRefused({
            message: `${placeId} answered a ${kind} with ${answer.kind}.`,
          }),
        )

  const MAX_PLACE_READ_BYTES = 16 * 1024 * 1024

  const placeTree = (placeId: string, signal?: AbortSignal): Tree => {
    const failedRead = (refused: PlaceRefused) =>
      refused.code === "failed"
        ? missing()
        : new FileFailure({ failure: "not_found", message: refused.message })
    const reading = <A>(
      toolName: string,
      operation: PlaceOperation,
      kind: PlaceAnswer["kind"],
      map: (answer: PlaceAnswer) => A,
    ) =>
      Effect.gen(function* () {
        if (signal?.aborted) {
          return yield* new PlaceRefused({
            message: "This Cursor operation was canceled.",
          })
        }
        const toolCallId = yield* calls.forRead
        const answer = yield* placeCall(
          placeId,
          toolName,
          toolCallId,
          operation,
          signal,
        ).pipe(
          Effect.retry({
            times: READ_RETRIES,
            schedule: Schedule.spaced(READ_RETRY_SPACING),
            while: (refused) => refused.code === "failed" && !signal?.aborted,
          }),
        )
        return map(yield* answered(answer, kind, placeId))
      }).pipe(Effect.provide(placesLayer))
    const changing = (
      toolName: string,
      operation: PlaceOperation,
      kind: PlaceAnswer["kind"],
    ) =>
      Effect.gen(function* () {
        if (signal?.aborted) {
          yield* new PlaceRefused({
            message: "This Cursor operation was canceled.",
          })
          return
        }
        const toolCallId = yield* calls.forChange
        const answer = yield* placeCall(
          placeId,
          toolName,
          toolCallId,
          operation,
          signal,
        )
        yield* answered(answer, kind, placeId)
      }).pipe(
        Effect.provide(placesLayer),
        Effect.mapError(
          (refused) =>
            new FileFailure({
              failure: "write_failed",
              message: refused.message,
            }),
        ),
      )
    return {
      concurrency: PLACE_CONCURRENCY,
      stat: (path) =>
        reading("read", { kind: "file.stat", path }, "file.stat", (answer) =>
          answer.kind !== "file.stat" || !answer.exists
            ? ("missing" as const)
            : answer.type === "directory"
              ? ("directory" as const)
              : ("file" as const),
        ).pipe(
          Effect.mapError(
            (refused) =>
              new FileFailure({
                failure: "not_found",
                message: refused.message,
              }),
          ),
        ),
      children: (path) =>
        reading("ls", { kind: "file.list", path }, "file.list", (answer) =>
          answer.kind !== "file.list"
            ? []
            : answer.entries.flatMap(
                (entry): ReadonlyArray<Listed> =>
                  entry.type === "directory"
                    ? [{ name: entry.name, kind: "directory", size: null }]
                    : entry.type === "file" || entry.type === "symlink"
                      ? [{ name: entry.name, kind: "file", size: null }]
                      : [],
              ),
        ).pipe(Effect.mapError(failedRead)),
      read: (path, limit) =>
        Effect.gen(function* () {
          const cap =
            limit === undefined
              ? MAX_PLACE_READ_BYTES
              : Math.min(limit, MAX_PLACE_READ_BYTES)
          const chunks: Array<Uint8Array> = []
          let offset = 0
          let total = 0
          while (true) {
            if (signal?.aborted) {
              return yield* new PlaceRefused({
                message: "This Cursor file read was canceled.",
              })
            }
            const wanted = Math.min(PLACE_READ_CHUNK_BYTES, cap - offset)
            if (wanted <= 0) break
            const chunk = yield* reading(
              "read",
              { kind: "file.read", path, offset, length: wanted },
              "file.read",
              (answer) =>
                answer.kind === "file.read"
                  ? { bytes: bytesOf(answer.content), size: answer.size }
                  : { bytes: new Uint8Array(), size: 0 },
            )
            if (limit === undefined && chunk.size > MAX_PLACE_READ_BYTES) {
              return yield* new PlaceRefused({
                message: `File ${path} is ${chunk.size} bytes, larger than the ${MAX_PLACE_READ_BYTES}-byte limit; inspect slices with shell instead.`,
              })
            }
            chunks.push(chunk.bytes)
            offset += chunk.bytes.byteLength
            total = chunk.size
            if (chunk.bytes.byteLength === 0 || offset >= total) break
          }
          const bytes = new Uint8Array(offset)
          let at = 0
          for (const chunk of chunks) {
            bytes.set(chunk, at)
            at += chunk.byteLength
          }
          return bytes
        }).pipe(Effect.mapError(failedRead)),
      write: (path, bytes) => writeInPlace(changing, path, bytes),
      remove: (path) =>
        changing("delete", { kind: "file.remove", path }, "file.remove"),
    }
  }

  const writeInPlace = (
    changing: (
      toolName: string,
      operation: PlaceOperation,
      kind: PlaceAnswer["kind"],
    ) => Effect.Effect<void, FileFailure>,
    path: string,
    bytes: Uint8Array,
  ) =>
    changing(
      "edit",
      { kind: "file.write", path, content: Base64.encode(bytes) },
      "file.write",
    )

  const placeIds = Effect.gen(function* () {
    const toolCallId = yield* calls.forRead
    const listed = yield* Effect.tryPromise(() =>
      ports.callTool({
        name: "places",
        toolCallId,
        arguments: {},
        signal: AbortSignal.timeout(30_000),
      }),
    ).pipe(Effect.option)
    if (Option.isNone(listed)) return []
    return [
      ...new Set(
        [...JSON.stringify(listed.value).matchAll(PLACE_ID_PATTERN)].map(
          (found) => found[1] ?? "",
        ),
      ),
    ].filter((id) => id.length > 0)
  }).pipe(Effect.provide(placesLayer))

  const placesFile = (file: CursorFileAsk) =>
    Effect.gen(function* () {
      const path = normalized(
        file.method === "list"
          ? file.prefix
          : file.method === "glob"
            ? file.dir
            : file.path,
      )
      const segments = path.split("/").filter((segment) => segment.length > 0)
      const placeId = segments[0]
      if (placeId === undefined) {
        if (file.method === "stat")
          return { kind: "stat", info: "directory" } satisfies CursorAnswer
        if (file.method === "list" || file.method === "glob") {
          const ids = yield* placeIds
          return {
            kind: "entries",
            entries: ids
              .map((id) => ({
                path: `/${id}`,
                kind: "directory" as const,
                size: null,
              }))
              .sort((left, right) => (left.path < right.path ? -1 : 1)),
          } satisfies CursorAnswer
        }
        if (file.method === "grep")
          return { kind: "matches", matches: [] } satisfies CursorAnswer
        return yield* new FileFailure({
          failure: file.method === "read" ? "not_found" : "write_failed",
          message:
            "Name a place's folder under /env, such as /env/<place id>/<path>.",
        })
      }
      const inner = `/${segments.slice(1).join("/")}`
      const prefix = `/${placeId}`
      const answer = yield* answerFile(
        placeTree(placeId),
        withPath(file, inner),
      )
      return withPrefix(answer, prefix)
    })

  const placeInUse = () => ports.places?.defaultPlace

  const folders = new Map<string, Promise<string | undefined>>()
  let toldFolder: string | undefined
  const folderIn = (place: string) => {
    const held = folders.get(place)
    if (held !== undefined) return held
    const asked = Effect.runPromise(
      Effect.gen(function* () {
        const answer = yield* placeCall(
          place,
          "session",
          yield* calls.forRead,
          { kind: "session" },
        )
        return (yield* answered(answer, "session", place)).folder
      }).pipe(Effect.provide(placesLayer)),
    ).catch(() => {
      folders.delete(place)
      return undefined
    })
    folders.set(place, asked)
    return asked
  }
  const folderSoon = (place: string) =>
    Promise.race([
      folderIn(place),
      new Promise<undefined>((done) =>
        setTimeout(() => done(undefined), CURSOR_PLACE_WAIT_MS),
      ),
    ])
  const workspace = Effect.promise(async () => {
    const place = placeInUse()
    if (place === undefined) return undefined
    const folder = await folderSoon(place)
    if (folder !== undefined) toldFolder = folder
    return folder
  })
  const inPlaceFolder = (path: string, place: string) =>
    Effect.promise(async () => {
      const told = toldFolder
      if (told === undefined || (path !== told && !path.startsWith(`${told}/`)))
        return path
      const folder = await folderSoon(place)
      return folder === undefined ? path : `${folder}${path.slice(told.length)}`
    })
  const inPlaceAsk = (file: CursorFileAsk, place: string) =>
    inPlaceFolder(
      file.method === "list"
        ? file.prefix
        : file.method === "glob"
          ? file.dir
          : file.path,
      place,
    ).pipe(Effect.map((path) => withPath(file, path)))

  const answerFileAsk = (
    ask: Extract<CursorAsk, { readonly kind: "file" }>,
    signal: AbortSignal,
  ): Promise<CursorAnswer> =>
    Effect.runPromise(
      (ask.tree !== "default"
        ? placesFile(ask.file)
        : placeInUse() === undefined
          ? Effect.fail(
              new FileFailure({
                failure:
                  ask.file.method === "write" || ask.file.method === "delete"
                    ? "write_failed"
                    : "not_found",
                message: CURSOR_NO_PLACE,
              }),
            )
          : Effect.suspend(() => {
              const place = placeInUse() ?? ""
              return inPlaceAsk(ask.file, place).pipe(
                Effect.flatMap((file) =>
                  answerFile(placeTree(place, signal), file),
                ),
              )
            })
      ).pipe(
        Effect.provide(placesLayer),
        Effect.catch((failure) =>
          Effect.succeed({
            kind: "failed" as const,
            failure: failure.failure,
            message: failure.message,
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed({
                kind: "failed" as const,
                failure:
                  ask.file.method === "write" || ask.file.method === "delete"
                    ? ("write_failed" as const)
                    : ("not_found" as const),
                message: `Outer could not answer this ${ask.file.method}: ${reasonOf(cause)}`,
              }),
        ),
      ),
    )

  const runInPlace = (
    placeId: string,
    toolName: string,
    toolCallId: string,
    command: string,
    timeoutMs: number,
    signal: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const started = yield* answered(
        yield* placeCall(
          placeId,
          toolName,
          calls.unique(toolCallId),
          { kind: "process.start", command, shell: "bash", stderr: "stdout" },
          signal,
        ),
        "process.start",
        placeId,
      )
      const processId = started.processId
      const stop = placeCall(placeId, toolName, toolCallId, {
        kind: "process.stop",
        processId,
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(
                "A Cursor command whose read failed was not stopped cleanly.",
                { processId, cause },
              ),
        ),
      )
      const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
      const decoder = new TextDecoder()
      let output = ""
      let from = { stdout: 0, stderr: 0 }
      while (true) {
        const remaining = deadline - (yield* Clock.currentTimeMillis)
        if (signal.aborted || remaining <= 0) {
          yield* stop
          return { output, exitCode: null, signal: null, stopped: true }
        }
        const read = yield* Effect.gen(function* () {
          return yield* answered(
            yield* placeCall(
              placeId,
              toolName,
              toolCallId,
              {
                kind: "process.output",
                processId,
                from,
                waitMs: Math.max(1, Math.min(PLACE_OUTPUT_WAIT_MS, remaining)),
              },
              signal,
            ),
            "process.output",
            placeId,
          )
        }).pipe(Effect.tapError(() => stop))
        const following = placeOutputFollowing(from, read.output)
        if (!following.ok) {
          yield* stop
          return yield* Effect.fail(
            new PlaceRefused({ message: following.reason }),
          )
        }
        for (const piece of read.output)
          output = capped(
            `${output}${decoder.decode(bytesOf(piece.data), { stream: true })}`,
          )
        if (read.notes !== undefined) output = capped(`${output}${read.notes}`)
        from = following.reached
        if (read.exit !== null) {
          if (read.output.length > 0)
            Effect.runFork(
              placeCall(placeId, toolName, toolCallId, {
                kind: "process.output",
                processId,
                from,
              }).pipe(Effect.ignore),
            )
          return {
            output,
            exitCode: read.exit.exitCode,
            signal: read.exit.signal,
            stopped: false,
          }
        }
      }
    })

  const shown = (
    ran: {
      readonly output: string
      readonly exitCode: number | null
      readonly signal: string | null
      readonly stopped: boolean
    },
    timeoutMs: number,
  ) => {
    const body = ran.output.length === 0 ? "(no output)" : ran.output
    return ran.stopped
      ? `${body}\n\nThe command was stopped after ${timeoutMs} ms.`
      : `${body}\n\nExit code: ${ran.exitCode === null ? "none" : ran.exitCode}${ran.signal === null ? "" : ` (ended by ${ran.signal})`}`
  }

  const answerTool = (
    ask: Extract<CursorAsk, { readonly kind: "tool" }>,
    signal: AbortSignal,
  ): Promise<CursorAnswer> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const args = yield* Schema.decodeUnknownEffect(ToolArgumentsSchema)(
          ask.arguments,
        ).pipe(
          Effect.mapError(
            () =>
              new PlaceRefused({
                message: `Outer could not read the arguments of this ${ask.tool} call.`,
              }),
          ),
        )
        const toolCallId =
          ask.toolCallId ??
          `cursor-${ask.tool}-${yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(Effect.orDie)}`
        const toolName = ask.tool === "shell" ? "shell" : "grep"
        const place =
          args.place === undefined || args.place === ""
            ? placeInUse()
            : args.place
        if (place === undefined)
          return yield* new PlaceRefused({ message: CURSOR_NO_PLACE })
        const timeoutMs = Math.min(
          SHELL_TIMEOUT_MAX_MS,
          Math.max(1, Math.floor(args.timeout_ms ?? SHELL_TIMEOUT_DEFAULT_MS)),
        )
        if (ask.tool === "shell") {
          const command = args.command ?? ""
          if (command.trim() === "")
            return yield* new PlaceRefused({ message: "Give shell a command." })
          const ran = yield* runInPlace(
            place,
            toolName,
            toolCallId,
            args.working_directory === undefined
              ? command
              : `cd ${shellQuote(yield* inPlaceFolder(args.working_directory, place))} && ${command}`,
            timeoutMs,
            signal,
          )
          return shown(ran, timeoutMs)
        }
        const pattern = args.pattern ?? ""
        if (pattern === "")
          return yield* new PlaceRefused({ message: "Give search a pattern." })
        const flags = args.case_insensitive === true ? ["-i"] : []
        const target = shellQuote(args.path ?? ".")
        const rg = [
          "rg --line-number --no-heading --color never --max-columns 500",
          ...flags,
          ...(args.glob === undefined ? [] : [`-g ${shellQuote(args.glob)}`]),
          `-e ${shellQuote(pattern)} -- ${target}`,
        ].join(" ")
        const grep = [
          "grep -rnE --binary-files=without-match",
          ...flags,
          ...(args.glob === undefined
            ? []
            : [`--include=${shellQuote(args.glob)}`]),
          `-e ${shellQuote(pattern)} -- ${target}`,
        ].join(" ")
        const ran = yield* runInPlace(
          place,
          toolName,
          toolCallId,
          `if command -v rg >/dev/null 2>&1; then ${rg}; else ${grep}; fi`,
          timeoutMs,
          signal,
        )
        return shown(ran, timeoutMs)
      }).pipe(
        Effect.map(
          (text): CursorAnswer => ({ kind: "tool", text, isError: false }),
        ),
        Effect.catch((refused) =>
          Effect.succeed({
            kind: "tool" as const,
            text: refused.message,
            isError: true,
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed({
                kind: "tool" as const,
                text: `Outer could not run ${ask.tool}: ${reasonOf(cause)}`,
                isError: true,
              }),
        ),
        Effect.provide(placesLayer),
      ),
    )

  return {
    get defaultPlace() {
      return placeInUse()
    },
    workspace,
    answer: (ask: CursorAsk, signal: AbortSignal) =>
      ask.kind === "file"
        ? answerFileAsk(ask, signal)
        : answerTool(ask, signal),
  }
}

function withPath(file: CursorFileAsk, path: string): CursorFileAsk {
  switch (file.method) {
    case "list":
      return { ...file, prefix: path }
    case "glob":
      return { ...file, dir: path }
    default:
      return { ...file, path }
  }
}

function withPrefix(answer: CursorAnswer, prefix: string): CursorAnswer {
  const placed = (path: string) => (path === "/" ? prefix : `${prefix}${path}`)
  switch (answer.kind) {
    case "entries":
      return {
        ...answer,
        entries: answer.entries.map((entry) => ({
          ...entry,
          path: placed(entry.path),
        })),
      }
    case "matches":
      return {
        ...answer,
        matches: answer.matches.map((match) => ({
          ...match,
          path: placed(match.path),
        })),
      }
    default:
      return answer
  }
}

export type CursorPlaces = ReturnType<typeof makeCursorPlaces>

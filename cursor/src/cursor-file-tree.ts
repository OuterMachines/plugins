import { Data, Effect, Result, Schema } from "effect"
import * as Base64 from "effect/encoding/Base64"

const WALK_ENTRY_CAP = 20_000
const WALK_DEPTH_CAP = 32
const GREP_FILE_MAX_BYTES = 2 * 1024 * 1024
const BINARY_SNIFF_BYTES = 8_000
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git"])
export class FileFailure extends Data.TaggedError("FileFailure")<{
  readonly failure:
    | "not_found"
    | "read_failed"
    | "write_failed"
    | "invalid_pattern"
  readonly message: string
}> {}

const missing = () => new FileFailure({ failure: "not_found", message: "" })

export type Listed = {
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
}

const WALK_EVERYTHING: WalkOptions = { maxDepth: null }

export type Tree = {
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

function utf8Text(bytes: Uint8Array) {
  return Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  )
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
          if (found.length + next.length >= WALK_ENTRY_CAP) break
          const path = joined(folder, child.name)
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
  query: {
    readonly pattern: string
    readonly caseInsensitive: boolean
    readonly path: string
    readonly glob?: string
    readonly maxResults: number
  },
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
          })).filter(
            (entry) =>
              entry.kind === "file" &&
              (query.glob === undefined ||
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
      if (matches.length >= cap) break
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
          if (matches.length >= cap) break
        }
        if (matches.length >= cap) break
      }
    }
    return matches
  })
}

const count = Schema.Int.check(Schema.isGreaterThan(0))
const path = Schema.NonEmptyString
const limit = Schema.optional(count)
const textFile = Schema.Struct({
  name: Schema.Literal("read"),
  path,
  limit,
  offset: Schema.optional(count),
})
const directory = Schema.Struct({
  name: Schema.Literal("ls"),
  path: Schema.optional(path),
  limit,
})
const files = Schema.Struct({
  name: Schema.Literal("glob"),
  globPattern: path,
  targetDirectory: Schema.optional(path),
  limit,
})
const matches = Schema.Struct({
  name: Schema.Literal("grep"),
  pattern: path,
  path: Schema.optional(path),
  glob: Schema.optional(path),
  caseInsensitive: Schema.optional(Schema.Boolean),
  limit,
})
const replace = Schema.Struct({
  name: Schema.Literal("edit"),
  path,
  oldString: path,
  newString: Schema.String,
  replaceAll: Schema.optional(Schema.Boolean),
})
const write = Schema.Struct({
  name: Schema.Literal("write"),
  path,
  content: Schema.String,
})
const remove = Schema.Struct({ name: Schema.Literal("delete"), path })
const decode = Schema.decodeUnknownEffect(
  Schema.Union([textFile, directory, files, matches, replace, write, remove]),
)
const invalid = () =>
  new FileFailure({
    failure: "write_failed",
    message: "Check the workspace operation and its arguments.",
  })

export function runCursorFile(
  tree: Tree,
  base: string,
  name: string,
  args: Readonly<Record<string, Schema.Json>>,
) {
  return Effect.gen(function* () {
    const task = yield* decode({ ...args, name }).pipe(Effect.mapError(invalid))
    const given =
      (task.name === "glob" ? task.targetDirectory : task.path) ?? "."
    const target = normalized(
      given.startsWith("/") ? given : joined(base, given),
    )
    const displayed = (file: string) =>
      file.startsWith(base + "/") ? relativeTo(base, file) : file
    switch (task.name) {
      case "write": {
        yield* tree.write(target, new TextEncoder().encode(task.content))
        return "Wrote " + given
      }
      case "delete": {
        if ((yield* tree.stat(target)) !== "file") return yield* missing()
        yield* tree.remove(target)
        return "Deleted " + given
      }
      case "read":
      case "edit": {
        if ((yield* tree.stat(target)) !== "file") return yield* missing()
        const bytes = yield* tree.read(target)
        const decoded = utf8Text(bytes)
        if (task.name === "read") {
          if (Result.isFailure(decoded)) return { base64: Base64.encode(bytes) }
          const from = (task.offset ?? 1) - 1
          if (from === 0 && task.limit === undefined) return decoded.success
          return decoded.success
            .split("\n")
            .slice(
              from,
              task.limit === undefined ? undefined : from + task.limit,
            )
            .join("\n")
        }
        if (Result.isFailure(decoded))
          return yield* new FileFailure({
            failure: "write_failed",
            message: "Only a UTF-8 text file can be edited.",
          })
        const content = decoded.success
        const at = content.indexOf(task.oldString)
        if (
          at < 0 ||
          (!task.replaceAll && content.indexOf(task.oldString, at + 1) >= 0)
        )
          return yield* new FileFailure({
            failure: "write_failed",
            message:
              "Check the current text. The requested edit needs one exact match unless replaceAll is set.",
          })
        const replaced = task.replaceAll
          ? content.replaceAll(task.oldString, () => task.newString)
          : content.replace(task.oldString, () => task.newString)
        yield* tree.write(target, new TextEncoder().encode(replaced))
        return "Edited " + given
      }
      case "ls":
      case "glob": {
        if ((yield* tree.stat(target)) !== "directory") return yield* missing()
        const entries = yield* walk(
          tree,
          target,
          task.name === "ls" ? { maxDepth: 1 } : WALK_EVERYTHING,
        )
        return entries
          .filter(
            (entry) =>
              task.name === "ls" ||
              (entry.kind === "file" &&
                globMatches(task.globPattern, relativeTo(target, entry.path))),
          )
          .slice(0, task.limit ?? 100)
          .map((entry) => ({ ...entry, path: displayed(entry.path) }))
      }
      case "grep": {
        const hits = yield* grepIn(tree, {
          pattern: task.pattern,
          glob: task.glob,
          path: target,
          caseInsensitive: task.caseInsensitive === true,
          maxResults: task.limit ?? 100,
        })
        return hits.map((entry) => ({ ...entry, path: displayed(entry.path) }))
      }
      default:
        return yield* invalid()
    }
  })
}

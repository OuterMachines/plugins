import {
  PINNED_SEARCH_FIELD,
  pinnedSearchCommand,
} from "@outer/plugin-helpers/pinned-search"
import { Option, Schema } from "effect"

type Json = Schema.Schema.Type<typeof Schema.Json>

type OpenCodeSearchAnswer =
  | { readonly result: Json }
  | { readonly error: string; readonly errorType: "tool.execution" }

type OpenCodeSearchPlan = {
  readonly command: string
  readonly target: string
  readonly render: (output: string) => OpenCodeSearchAnswer
}

const OMIT_SEARCH_LOGS =
  "--glob=!**/outer-opencode-tools.??????/run-??????/data/opencode/shell/**"
const SEARCH_LIMIT = 100
const LINE_CHARACTERS = 2_000
const SUBMATCHES = 100
const RIPGREP_LINES_PER_FILE = 4
const MISSING = "outer-search-missing"
const NOT_DIRECTORY = "outer-search-not-directory"
const NO_SEARCH = "outer-search-unavailable"
const OUTSIDE = "outer-search-outside"
const INVALID = "outer-search-invalid"
const SEARCH_MARKERS = {
  noSearch: NO_SEARCH,
  missing: MISSING,
  notDirectory: NOT_DIRECTORY,
  outside: OUTSIDE,
}

export const OPENCODE_SEARCH_BINARIES: ReadonlyArray<string> = [
  '"$(command -v rg 2>/dev/null)"',
]

const GlobInputSchema = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optional(Schema.NullOr(Schema.String)),
  hidden: Schema.optional(Schema.NullOr(Schema.Boolean)),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
})

const GrepInputSchema = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optional(Schema.NullOr(Schema.String)),
  include: Schema.optional(Schema.NullOr(Schema.String)),
  literal: Schema.optional(Schema.NullOr(Schema.Boolean)),
  caseSensitive: Schema.optional(Schema.NullOr(Schema.Boolean)),
  limit: Schema.optional(Schema.NullOr(Schema.Number)),
})

const RipgrepMatchSchema = Schema.Struct({
  type: Schema.Literal("match"),
  data: Schema.Struct({
    lines: Schema.Struct({ text: Schema.String }),
    line_number: Schema.Number,
    absolute_offset: Schema.Number,
    submatches: Schema.Array(
      Schema.Struct({
        match: Schema.Struct({ text: Schema.String }),
        start: Schema.Number,
        end: Schema.Number,
      }),
    ),
  }),
})
const decodeRipgrepMatch = Schema.decodeUnknownOption(
  Schema.fromJsonString(RipgrepMatchSchema),
)

function shellQuoted(text: string) {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

export function openCodeResolvedIn(folder: string, path: string) {
  const parts: Array<string> = []
  for (const part of (path.startsWith("/") ? path : `${folder}/${path}`).split(
    "/",
  )) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

export function openCodeInsideFolder(folder: string, path: string) {
  const base = folder.endsWith("/") ? folder : `${folder}/`
  return path === folder || path.startsWith(base)
}

function relativeTo(folder: string, absolute: string) {
  const from = folder.split("/").filter((part) => part.length > 0)
  const to = absolute.split("/").filter((part) => part.length > 0)
  let shared = 0
  while (
    shared < from.length &&
    shared < to.length &&
    from[shared] === to[shared]
  )
    shared += 1
  return [...from.slice(shared).map(() => ".."), ...to.slice(shared)].join("/")
}

function parentOf(path: string) {
  const at = path.lastIndexOf("/")
  return at <= 0 ? "/" : path.slice(0, at)
}

function searchRoots(target: string, roots: ReadonlyArray<string>) {
  if (roots.some((root) => openCodeInsideFolder(root, target))) return roots
  const parent = parentOf(target)
  return parent === "/" ? [target] : [target, parent]
}

function wrapped(lines: ReadonlyArray<string>) {
  return [
    `outer_search=${shellQuoted(lines.join("\n"))}`,
    'if command -v bash >/dev/null 2>&1; then exec bash -c "$outer_search"; fi',
    'exec /bin/sh -c "$outer_search"',
  ].join("\n")
}

function patternCheck(
  binaries: ReadonlyArray<string>,
  matchArgs: ReadonlyArray<string>,
) {
  return [
    "outer_check=",
    `for candidate in ${binaries.join(" ")}; do if [ -x "$candidate" ]; then outer_check=$candidate; break; fi; done`,
    `if [ -n "$outer_check" ]; then outer_bad=$(printf "" | "$outer_check" --no-config ${matchArgs.map(shellQuoted).join(" ")} - 2>&1 >/dev/null); if [ $? -eq 2 ]; then printf "%s\\n%s\\n" ${INVALID} "$outer_bad"; exit 0; fi; fi`,
  ]
}

function failure(error: string): OpenCodeSearchAnswer {
  return { error, errorType: "tool.execution" }
}

function refused(
  output: string,
  given: string,
  tool: string,
): OpenCodeSearchAnswer | undefined {
  const lines = output.replace(/\n$/u, "").split("\n")
  const first = (lines[0] ?? "").trim()
  if (first === NO_SEARCH)
    return failure(
      `This place has no ripgrep for OpenCode's ${tool}, so nothing was searched.`,
    )
  if (first === MISSING) return failure(`Search path does not exist: ${given}`)
  if (first === NOT_DIRECTORY)
    return failure(`Search path is not a directory: ${given}`)
  if (first === OUTSIDE)
    return failure(
      `${given} leads through a link out of this Task's folder to ${lines[1] ?? "another folder"}, so nothing was searched. A path outside the folder is judged by its own path.`,
    )
  if (first === INVALID)
    return failure(`Invalid regex pattern: ${lines.slice(1).join("\n").trim()}`)
  return undefined
}

function listed(output: string) {
  return output
    .replace(/\n$/u, "")
    .split("\n")
    .slice(1)
    .filter((line) => line.length > 0)
}

function truncationNote(shown: number) {
  return `(Results are truncated: showing first ${String(shown)} results. Consider using a more specific path or pattern.)`
}

function limitOf(given: number | null | undefined) {
  return given !== null &&
    given !== undefined &&
    Number.isInteger(given) &&
    given > 0
    ? given
    : SEARCH_LIMIT
}

export function openCodeGlobPlan(
  given: Json,
  folder: string,
  binaries: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
): OpenCodeSearchPlan | OpenCodeSearchAnswer {
  const decoded = Schema.decodeUnknownOption(GlobInputSchema)(given)
  if (Option.isNone(decoded))
    return failure("OpenCode's glob needs a pattern that is a string.")
  const input = decoded.value
  const path =
    input.path === null ||
    input.path === undefined ||
    input.path === "undefined" ||
    input.path === "null"
      ? undefined
      : input.path
  const shown = path ?? "."
  const target = openCodeResolvedIn(folder, shown)
  const limit = limitOf(input.limit)
  const hidden = input.hidden === true
  return {
    target,
    command: wrapped([
      pinnedSearchCommand({
        binaries,
        target,
        roots: searchRoots(target, roots),
        directoryOnly: true,
        listArgs: [
          "--files",
          ...(hidden ? ["--hidden"] : []),
          `--glob=${input.pattern}`,
          ...(hidden ? [] : ["--glob=!**/.*"]),
          "--glob=!**/.git/**",
          OMIT_SEARCH_LOGS,
          "--sortr=modified",
        ],
        step: { kind: "names" },
        offset: 0,
        limit: limit + 1,
        markers: SEARCH_MARKERS,
      }),
    ]),
    render: (output) => {
      const refusal = refused(output, shown, "glob")
      if (refusal !== undefined) return refusal
      const found = listed(output)
      const truncated = found.length > limit
      const paths = found.slice(0, limit)
      const lines = paths.length === 0 ? ["No files found"] : [...paths]
      if (truncated) lines.push("", truncationNote(paths.length))
      return {
        result: {
          output: paths.map((absolute) => ({
            path: relativeTo(folder, absolute),
            type: "file",
          })),
          content: lines.join("\n"),
          metadata: { count: paths.length, truncated },
        },
      }
    },
  }
}

type GrepMatch = {
  readonly path: string
  readonly line: number
  readonly offset: number
  readonly text: string
  readonly submatches: ReadonlyArray<{
    readonly text: string
    readonly start: number
    readonly end: number
  }>
}

function grepMatches(lines: ReadonlyArray<string>) {
  const matches: Array<GrepMatch> = []
  for (const line of lines) {
    const at = line.indexOf(PINNED_SEARCH_FIELD)
    if (at < 0) continue
    const decoded = decodeRipgrepMatch(line.slice(at + 1))
    if (Option.isNone(decoded)) continue
    const data = decoded.value.data
    matches.push({
      path: line.slice(0, at),
      line: data.line_number,
      offset: data.absolute_offset,
      text:
        data.lines.text.length > LINE_CHARACTERS
          ? `${data.lines.text.slice(0, LINE_CHARACTERS)}...`
          : data.lines.text,
      submatches: data.submatches.slice(0, SUBMATCHES).map((submatch) => ({
        text: submatch.match.text,
        start: submatch.start,
        end: submatch.end,
      })),
    })
  }
  return matches
}

export function openCodeGrepPlan(
  given: Json,
  folder: string,
  binaries: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
): OpenCodeSearchPlan | OpenCodeSearchAnswer {
  const decoded = Schema.decodeUnknownOption(GrepInputSchema)(given)
  if (Option.isNone(decoded) || decoded.value.pattern.length === 0)
    return failure("Pattern must not be empty")
  const input = decoded.value
  const shown = input.path ?? "."
  const target = openCodeResolvedIn(folder, shown)
  const limit = limitOf(input.limit)
  const matchArgs = [
    ...(input.literal === true ? ["--fixed-strings"] : []),
    ...(input.caseSensitive === false ? ["--ignore-case"] : []),
    "-e",
    input.pattern,
  ]
  const include =
    input.include === null ||
    input.include === undefined ||
    input.include === ""
      ? []
      : [`--glob=${input.include}`]
  return {
    target,
    command: wrapped([
      ...patternCheck(binaries, matchArgs),
      pinnedSearchCommand({
        binaries,
        target,
        roots: searchRoots(target, roots),
        directoryOnly: false,
        listArgs: [
          "--hidden",
          "--no-messages",
          ...include,
          "--glob=!**/.git/**",
          OMIT_SEARCH_LOGS,
          "--sort=path",
          "-l",
          ...matchArgs,
        ],
        step: {
          kind: "content",
          searchArgs: [
            "--json",
            `--max-count=${String(limit + 1)}`,
            ...matchArgs,
          ],
        },
        offset: 0,
        limit: RIPGREP_LINES_PER_FILE * (limit + 2),
        markers: SEARCH_MARKERS,
      }),
    ]),
    render: (output) => {
      const refusal = refused(output, shown, "grep")
      if (refusal !== undefined) return refusal
      const found = grepMatches(listed(output))
      const truncated = found.length > limit
      const matches = found.slice(0, limit)
      const lines =
        matches.length === 0
          ? ["No matches found"]
          : [`Found ${String(matches.length)} matches`]
      let current = ""
      for (const match of matches) {
        if (current !== match.path) {
          if (current !== "") lines.push("")
          current = match.path
          lines.push(`${match.path}:`)
        }
        lines.push(`  Line ${String(match.line)}: ${match.text}`)
      }
      if (truncated) lines.push("", truncationNote(matches.length))
      return {
        result: {
          output: matches.map((match) => ({
            entry: { path: relativeTo(folder, match.path), type: "file" },
            line: match.line,
            offset: match.offset,
            text: match.text,
            submatches: match.submatches,
          })),
          content: lines.join("\n"),
          metadata: { matches: matches.length, truncated },
        },
      }
    },
  }
}

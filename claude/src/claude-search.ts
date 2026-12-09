import {
  PINNED_SEARCH_FIELD,
  type PinnedSearchStep,
  pinnedSearchCommand,
  pinnedSearchInBash,
  pinnedSearchRoots,
} from "@outer/plugin-helpers/pinned-search"
import { Option, Schema } from "effect"

const GREP_DEFAULT_LIMIT = 250
const GLOB_LIMIT = 100
const VERSION_CONTROL_FOLDERS = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"]
const FIELD = PINNED_SEARCH_FIELD
const MISSING = "outer-search-missing"
const NOT_DIRECTORY = "outer-search-not-directory"
const NO_SEARCH = "outer-search-unavailable"
const OUTSIDE = "outer-search-outside"
const OMITTED_LINE = /^\[Omitted long line with \d+ matches?\]$/u
const CWD_NOTE = "Note: your current working directory is"

const GrepInputSchema = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optional(Schema.String),
  glob: Schema.optional(Schema.String),
  output_mode: Schema.optional(
    Schema.Literals(["content", "files_with_matches", "count"]),
  ),
  "-B": Schema.optional(Schema.Number),
  "-A": Schema.optional(Schema.Number),
  "-C": Schema.optional(Schema.Number),
  context: Schema.optional(Schema.Number),
  "-n": Schema.optional(Schema.Boolean),
  "-i": Schema.optional(Schema.Boolean),
  "-o": Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.String),
  head_limit: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
  multiline: Schema.optional(Schema.Boolean),
})
type GrepInput = Schema.Schema.Type<typeof GrepInputSchema>

const GlobInputSchema = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optional(Schema.String),
})

function resolvedIn(cwd: string, path: string) {
  const parts: Array<string> = []
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split(
    "/",
  )) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

function shownFrom(cwd: string, absolute: string) {
  const base = cwd.endsWith("/") ? cwd : `${cwd}/`
  if (absolute === cwd) return "."
  return absolute.startsWith(base) ? absolute.slice(base.length) : absolute
}

function globDirectory(pattern: string, cwd: string) {
  if (!pattern.startsWith("/"))
    return { directory: cwd, pattern, inPattern: false }
  const parts = pattern.split("/")
  let fixed = 1
  while (fixed < parts.length - 1 && !/[*?[\]{}!]/u.test(parts[fixed] ?? ""))
    fixed += 1
  return {
    directory: parts.slice(0, fixed).join("/") || "/",
    pattern: parts.slice(fixed).join("/"),
    inPattern: true,
  }
}

function matchArguments(input: GrepInput) {
  const args: Array<string> = []
  if (input.multiline === true) args.push("-U", "--multiline-dotall")
  if (input["-i"] === true) args.push("-i")
  if (input.pattern.startsWith("-")) args.push("-e", input.pattern)
  else args.push(input.pattern)
  return args
}

function grepListArguments(input: GrepInput) {
  const mode = input.output_mode ?? "files_with_matches"
  const args = ["--hidden"]
  for (const folder of VERSION_CONTROL_FOLDERS)
    args.push("--glob", `!${folder}`)
  args.push("-l")
  if (mode === "files_with_matches") args.push("--sortr=modified")
  if (input.type !== undefined && input.type.length > 0)
    args.push("--type", input.type)
  if (input.glob !== undefined)
    for (const part of input.glob.split(/\s+/u))
      for (const glob of part.includes("{") && part.includes("}")
        ? [part]
        : part.split(",").filter(Boolean))
        args.push("--glob", glob)
  args.push(...matchArguments(input))
  return args
}

function grepStep(input: GrepInput): PinnedSearchStep {
  const mode = input.output_mode ?? "files_with_matches"
  if (mode === "files_with_matches")
    return { kind: "files", searchArgs: matchArguments(input) }
  if (mode === "count")
    return { kind: "count", searchArgs: matchArguments(input) }
  const args = ["--max-columns", "500"]
  if (input["-o"] === true) args.push("-o")
  const context = input.context ?? input["-C"]
  if (context !== undefined) args.push("-C", String(context))
  else {
    if (input["-B"] !== undefined) args.push("-B", String(input["-B"]))
    if (input["-A"] !== undefined) args.push("-A", String(input["-A"]))
  }
  return { kind: "content", searchArgs: [...args, ...matchArguments(input)] }
}

type ClaudeSearchPlan = {
  readonly command: string
  readonly target: string
  readonly render: (output: string) => {
    readonly text: string
    readonly isError: boolean
  }
}

const SEARCH_MARKERS = {
  noSearch: NO_SEARCH,
  missing: MISSING,
  notDirectory: NOT_DIRECTORY,
  outside: OUTSIDE,
}

function missingText(kind: string, given: string, cwd: string) {
  return `${kind}: ${given}. ${CWD_NOTE} ${cwd}.`
}

function pagination(limit: number | undefined, offset: number) {
  const parts: Array<string> = []
  if (limit !== undefined) parts.push(`limit: ${String(limit)}`)
  if (offset > 0) parts.push(`offset: ${String(offset)}`)
  return parts.join(", ")
}

function splitOutput(output: string) {
  const lines = output.replace(/\n$/u, "").split("\n")
  const total = Number.parseInt(lines[0] ?? "0", 10)
  return {
    total: Number.isNaN(total) ? 0 : total,
    lines: lines.slice(1).filter((line) => line.length > 0),
  }
}

function special(output: string, given: string, cwd: string, kind: string) {
  const first = output.trim()
  if (first === NO_SEARCH)
    return {
      text: "<tool_use_error>This place has no search program for Claude's tools, so nothing was searched.</tool_use_error>",
      isError: true,
    }
  if (first === MISSING)
    return { text: missingText(kind, given, cwd), isError: true }
  if (first === NOT_DIRECTORY)
    return {
      text: `Path is not a directory: ${given}`,
      isError: true,
    }
  const lines = output.split("\n")
  if (lines[0] === OUTSIDE)
    return {
      text: `<tool_use_error>${given} leads through a link out of this Task's folder to ${lines[1] ?? "another folder"}, so nothing was searched. A path outside the folder is judged by its own path.</tool_use_error>`,
      isError: true,
    }
  return undefined
}

export function claudeGrepPlan(
  given: Schema.Json,
  cwd: string,
  binaries: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
): ClaudeSearchPlan | string {
  const decoded = Schema.decodeUnknownOption(GrepInputSchema)(given)
  if (Option.isNone(decoded))
    return "<tool_use_error>The pattern must be a string.</tool_use_error>"
  const input = decoded.value
  const mode = input.output_mode ?? "files_with_matches"
  const target = resolvedIn(cwd, input.path ?? ".")
  const offset = input.offset ?? 0
  const limit =
    input.head_limit === 0
      ? undefined
      : (input.head_limit ?? GREP_DEFAULT_LIMIT)
  const showNumbers = input["-n"] !== false
  return {
    target,
    command: pinnedSearchInBash(
      pinnedSearchCommand({
        binaries,
        target,
        roots: pinnedSearchRoots(target, roots),
        directoryOnly: false,
        listArgs: grepListArguments(input),
        step: grepStep(input),
        offset,
        limit: limit === undefined ? undefined : limit + 1,
        markers: SEARCH_MARKERS,
      }),
    ),
    render: (output) => {
      const refused = special(
        output,
        input.path ?? ".",
        cwd,
        "Path does not exist",
      )
      if (refused !== undefined) return refused
      const split = splitOutput(output)
      const more = limit !== undefined && split.lines.length > limit
      const items = more ? split.lines.slice(0, limit) : split.lines
      const applied = more ? limit : undefined
      const pages = pagination(applied, offset)
      if (mode === "files_with_matches") {
        if (items.length === 0)
          return {
            text:
              offset > 0 && split.total > 0
                ? `No entries at this offset. [Showing results with pagination = ${pages}]`
                : "No files found",
            isError: false,
          }
        return {
          text: `Found ${String(items.length)} ${items.length === 1 ? "file" : "files"}${pages ? ` ${pages}` : ""}\n${items.map((path) => shownFrom(cwd, path)).join("\n")}`,
          isError: false,
        }
      }
      if (mode === "count") {
        let matches = 0
        let files = 0
        const shown = items.map((line) => {
          const [path = "", count = ""] = line.split(FIELD)
          return `${shownFrom(cwd, path)}:${count}`
        })
        for (const line of split.lines) {
          const count = Number.parseInt(line.split(FIELD)[1] ?? "", 10)
          if (!Number.isNaN(count)) {
            matches += count
            files += 1
          }
        }
        const body =
          shown.join("\n") ||
          (matches > 0 ? "No entries at this offset" : "No matches found")
        return {
          text: `${body}\nFound ${String(matches)} total ${matches === 1 ? "occurrence" : "occurrences"} across ${String(files)} ${files === 1 ? "file" : "files"}.${pages ? ` with pagination = ${pages}` : ""}`,
          isError: false,
        }
      }
      const shown = items.map((line) => {
        const at = line.indexOf(FIELD)
        if (at < 0) return line
        const path = shownFrom(cwd, line.slice(0, at))
        const rest = line.slice(at + 1)
        const numbered = /^(\d+)([:-])/u.exec(rest)
        const separator = numbered?.[2] ?? ":"
        const text = numbered === null ? rest : rest.slice(numbered[0].length)
        const kept = OMITTED_LINE.test(text)
          ? separator === ":"
            ? "[Omitted long matching line]"
            : "[Omitted long context line]"
          : text
        return `${path}${separator}${showNumbers && numbered !== null ? `${numbered[1]}${separator}` : ""}${kept}`
      })
      const body =
        shown.join("\n") ||
        (offset > 0 && split.total > 0
          ? "No entries at this offset"
          : "No matches found")
      return {
        text: pages
          ? `${body}\n[Showing results with pagination = ${pages}]`
          : body,
        isError: false,
      }
    },
  }
}

export function claudeGlobPlan(
  given: Schema.Json,
  cwd: string,
  binaries: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
): ClaudeSearchPlan | string {
  const decoded = Schema.decodeUnknownOption(GlobInputSchema)(given)
  if (Option.isNone(decoded))
    return "<tool_use_error>The pattern must be a string.</tool_use_error>"
  const input = decoded.value
  const split = globDirectory(input.pattern, cwd)
  const target = split.inPattern
    ? split.directory
    : resolvedIn(cwd, input.path ?? ".")
  return {
    target,
    command: pinnedSearchInBash(
      pinnedSearchCommand({
        binaries,
        target,
        roots: pinnedSearchRoots(target, roots),
        directoryOnly: true,
        listArgs: [
          "--files",
          "--glob",
          split.pattern,
          "--sort=modified",
          "--no-ignore",
          "--hidden",
        ],
        step: { kind: "names" },
        offset: 0,
        limit: GLOB_LIMIT,
        markers: SEARCH_MARKERS,
      }),
    ),
    render: (output) => {
      const refused = special(
        output,
        input.path ?? split.directory,
        cwd,
        "Directory does not exist",
      )
      if (refused !== undefined) return refused
      const found = splitOutput(output)
      if (found.lines.length === 0)
        return { text: "No files found", isError: false }
      const shown = found.lines.map((path) => shownFrom(cwd, path))
      return {
        text:
          found.total > shown.length
            ? `${shown.join("\n")}\n(Showing ${String(shown.length)} of ${String(found.total)} matching files; ${String(found.total - shown.length)} more are not listed. Narrow the pattern or path to see the rest.)`
            : shown.join("\n"),
        isError: false,
      }
    },
  }
}

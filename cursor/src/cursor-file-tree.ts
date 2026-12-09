import type {
  CursorAnswer,
  CursorAsk,
  CursorFileAsk,
  CursorTree,
} from "#cursor/cursor-host-protocol"
import type * as CursorSdk from "@cursor/sdk"
import type {
  DirEntry,
  FileSystem,
  FSGrepResult,
  SDKCustomTool,
  SDKJsonValue,
} from "@cursor/sdk"
import { Result } from "effect"
import * as Base64 from "effect/encoding/Base64"

export const CURSOR_PLACES_MOUNT = "/env"
export const CURSOR_SHELL_TOOL = "shell"
export const CURSOR_SEARCH_TOOL = "search"
export const CURSOR_PLACE_TOOL_NAMES: ReadonlyArray<string> = [
  "read",
  "ls",
  "glob",
  "grep",
  "edit",
  "delete",
  CURSOR_SHELL_TOOL,
]

export type CursorFileKit = Pick<
  typeof CursorSdk,
  | "unionFs"
  | "FileNotFoundError"
  | "WriteFailedError"
  | "InvalidGrepPatternError"
>

type CursorAsker = (ask: CursorAsk) => Promise<CursorAnswer>

function unexpected(answer: CursorAnswer, wanted: string) {
  return new Error(
    `Outer answered a ${wanted} on Cursor's file tree with ${answer.kind}.`,
  )
}

function count(value: number | undefined) {
  return value === undefined || !Number.isFinite(value)
    ? null
    : Math.max(0, Math.floor(value))
}

function placeTree(
  kit: CursorFileKit,
  ask: CursorAsker,
  tree: CursorTree,
): FileSystem {
  const asked = (file: CursorFileAsk) => ask({ kind: "file", tree, file })
  const failure = (answer: CursorAnswer, path: string, pattern?: string) => {
    if (answer.kind !== "failed") return undefined
    switch (answer.failure) {
      case "not_found":
        return answer.message === ""
          ? new kit.FileNotFoundError(path)
          : new kit.FileNotFoundError(path, answer.message)
      case "write_failed":
        return new kit.WriteFailedError(path, answer.message)
      case "invalid_pattern":
        return new kit.InvalidGrepPatternError(pattern ?? "", path)
    }
    return answer.failure satisfies never
  }
  const entriesOf = async (file: CursorFileAsk, path: string) => {
    const answer = await asked(file)
    const failed = failure(answer, path)
    if (failed !== undefined) throw failed
    if (answer.kind !== "entries") throw unexpected(answer, file.method)
    return answer.entries.map((entry) => {
      const listed: DirEntry = { path: entry.path, kind: entry.kind }
      if (entry.size !== null) listed.size = entry.size
      return listed
    })
  }
  const done = async (file: CursorFileAsk & { readonly path: string }) => {
    const answer = await asked(file)
    const failed = failure(answer, file.path)
    if (failed !== undefined) throw failed
    if (answer.kind !== "done") throw unexpected(answer, file.method)
  }
  return {
    async *list(prefix, options) {
      yield* await entriesOf(
        {
          method: "list",
          prefix: prefix ?? "/",
          maxDepth: count(options?.maxDepth),
          limit: count(options?.limit),
          excludes:
            options?.excludes === undefined ? null : [...options.excludes],
        },
        prefix ?? "/",
      )
    },
    async stat(path) {
      const answer = await asked({ method: "stat", path })
      const failed = failure(answer, path)
      if (failed !== undefined) throw failed
      if (answer.kind !== "stat") throw unexpected(answer, "stat")
      return { kind: answer.info }
    },
    async *glob(pattern, dir, options) {
      yield* await entriesOf(
        {
          method: "glob",
          pattern,
          dir: dir ?? "/",
          limit: count(options?.limit),
        },
        dir ?? "/",
      )
    },
    async read(path) {
      const answer = await asked({ method: "read", path })
      const failed = failure(answer, path)
      if (failed !== undefined) throw failed
      if (answer.kind !== "read") throw unexpected(answer, "read")
      if (answer.text) return answer.content
      return Result.getOrElse(
        Base64.decode(answer.content),
        () => new Uint8Array(),
      )
    },
    async *grep(query) {
      const path =
        query.path === undefined || query.path === "" ? "/" : query.path
      const answer = await asked({
        method: "grep",
        pattern: query.pattern,
        path,
        glob: query.glob ?? null,
        excludes: query.excludes === undefined ? null : [...query.excludes],
        caseInsensitive: query.caseInsensitive === true,
        maxResults: count(query.maxResults),
      })
      const failed = failure(answer, path, query.pattern)
      if (failed !== undefined) throw failed
      if (answer.kind !== "matches") throw unexpected(answer, "grep")
      yield* answer.matches.map(
        (match): FSGrepResult => ({
          path: match.path,
          lineNumber: match.lineNumber,
          line: match.line,
        }),
      )
    },
    async write(path, contents) {
      await done({
        method: "write",
        path,
        content:
          typeof contents === "string" ? contents : Base64.encode(contents),
        text: typeof contents === "string",
      })
    },
    async delete(path) {
      await done({ method: "delete", path })
    },
  }
}

export function cursorFileTree(
  kit: CursorFileKit,
  ask: CursorAsker,
): FileSystem {
  return kit.unionFs({
    "/": placeTree(kit, ask, "default"),
    [CURSOR_PLACES_MOUNT]: placeTree(kit, ask, "places"),
  })
}

const stringProperty = (description: string) => ({
  type: "string",
  description,
})

function toolOf(
  ask: CursorAsker,
  tool: "shell" | "search",
  definition: Omit<SDKCustomTool, "execute">,
): SDKCustomTool {
  return {
    ...definition,
    execute: async (args, context) => {
      const answer = await ask({
        kind: "tool",
        tool,
        toolCallId:
          context.toolCallId === undefined || context.toolCallId === ""
            ? null
            : context.toolCallId,
        arguments: args,
      })
      if (answer.kind !== "tool")
        return {
          content: [
            {
              type: "text",
              text: `Outer could not run ${tool}: it answered ${answer.kind}.`,
            },
          ],
          isError: true,
        }
      return {
        content: [{ type: "text", text: answer.text }],
        isError: answer.isError,
      }
    },
  }
}

export const CURSOR_PLACE_DESCRIPTION =
  "The id of the place to act in, one of those the places tool lists. Leave it out to act in the place you run in"

export function cursorPlaceTools(
  ask: CursorAsker,
  offered: {
    readonly tools: ReadonlyArray<string>
    readonly placeDescription: string
  },
): Readonly<Record<string, SDKCustomTool>> {
  const placeDescription = `${offered.placeDescription}.`
  const shellSchema = {
    type: "object",
    properties: {
      command: stringProperty("The command to run, as one bash command line."),
      place: stringProperty(placeDescription),
      working_directory: stringProperty(
        "The folder in that place to start in. Leave it out to start in this Task's working folder there.",
      ),
      timeout_ms: {
        type: "integer",
        description:
          "Stop the command after this many milliseconds. Defaults to 120000; at most 1800000.",
      },
    },
    required: ["command"],
  } satisfies Record<string, SDKJsonValue>
  const searchSchema = {
    type: "object",
    properties: {
      pattern: stringProperty(
        "A ripgrep regular expression (grep -E where ripgrep is absent).",
      ),
      place: stringProperty(placeDescription),
      path: stringProperty(
        "The file or folder in that place to search. Leave it out to search this Task's working folder there.",
      ),
      glob: stringProperty("Only search files whose name matches this glob."),
      case_insensitive: { type: "boolean" },
    },
    required: ["pattern"],
  } satisfies Record<string, SDKJsonValue>
  const tools = {
    [CURSOR_SHELL_TOOL]: toolOf(ask, "shell", {
      description:
        "Run a shell command in one of the places attached to this Space and get its output, stdout and stderr together in the order written, and its exit code. Use it wherever you would use a terminal: builds, tests, git, installing packages. Name the place to run it there; each place has a working folder of its own for this Task, and a cd carries to its next command only in a place other than yours.",
      inputSchema: shellSchema,
      annotations: { destructiveHint: true, readOnlyHint: false },
    }),
    [CURSOR_SEARCH_TOOL]: toolOf(ask, "search", {
      description:
        "Search file contents inside one place with ripgrep and get each matching line as path:line:text. It runs where the files are, so prefer it to Grep for files under /env/<place id>/, which Grep reads one by one across the link.",
      inputSchema: searchSchema,
      annotations: { readOnlyHint: true },
    }),
  }
  const kept = new Set([
    ...(offered.tools.includes(CURSOR_SHELL_TOOL) ? [CURSOR_SHELL_TOOL] : []),
    ...(offered.tools.includes("grep") ? [CURSOR_SEARCH_TOOL] : []),
  ])
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => kept.has(name)),
  )
}

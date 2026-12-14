import {
  type Tree,
  type Listed,
  FileFailure,
  runCursorFile,
} from "#cursor/cursor-file-tree"
import {
  type ExecutorPorts,
  type ExecutorToolCall,
  type ExecutorToolResult,
  workspaceRefusal,
} from "@outer/processor/executor"
import type { PlaceAnswer, PlaceOperation } from "@outer/services/place"
import { Data, Effect, Result, Schedule, Schema } from "effect"
import * as Base64 from "effect/encoding/Base64"

const PLACE_READ_CHUNK_BYTES = 1024 * 1024
const PLACE_CONCURRENCY = 16
const READ_RETRIES = 3
const READ_RETRY_SPACING = "200 millis"
function bytesOf(content: string) {
  const decoded = Base64.decode(content)
  return Result.isFailure(decoded) ? undefined : decoded.success
}

class PlaceRefused extends Data.TaggedError("PlaceRefused")<{
  readonly message: string
  readonly code?: string
}> {}

function answeredAs<K extends PlaceAnswer["kind"]>(
  answer: PlaceAnswer,
  kind: K,
): answer is Extract<PlaceAnswer, { readonly kind: K }> {
  return answer.kind === kind
}

export async function cursorWorkspace(
  ports: ExecutorPorts,
  call: ExecutorToolCall,
  args: Readonly<Record<string, Schema.Json>>,
  place: string,
): Promise<ExecutorToolResult> {
  const { signal, toolCallId } = call
  const placeCall = (
    placeId: string,
    toolName: string,
    operation: PlaceOperation,
  ) =>
    Effect.gen(function* () {
      const places = ports.places
      if (places === undefined)
        return yield* new PlaceRefused({
          message: `Cursor cannot reach the ${placeId} place from here, so nothing ran.`,
        })
      const result = yield* Effect.tryPromise({
        try: () =>
          places.call({ placeId, toolCallId, toolName, operation }, { signal }),
        catch: () =>
          new PlaceRefused({
            message:
              "The connection was interrupted. Check the effect before trying again.",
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

  const placeTree = (placeId: string): Tree => {
    const failedRead = (refused: PlaceRefused) =>
      new FileFailure({ failure: "read_failed", message: refused.message })
    const reading = <A>(
      toolName: string,
      operation: PlaceOperation,
      kind: PlaceAnswer["kind"],
      map: (answer: PlaceAnswer) => A,
    ) =>
      Effect.gen(function* () {
        if (signal.aborted) {
          return yield* new PlaceRefused({
            message: "This Cursor operation was canceled.",
          })
        }
        const answer = yield* placeCall(placeId, toolName, operation).pipe(
          Effect.retry({
            times: READ_RETRIES,
            schedule: Schedule.spaced(READ_RETRY_SPACING),
            while: (refused) => refused.code === "failed" && !signal.aborted,
          }),
        )
        return map(yield* answered(answer, kind, placeId))
      })
    const changing = (
      toolName: string,
      operation: PlaceOperation,
      kind: PlaceAnswer["kind"],
    ) =>
      Effect.gen(function* () {
        if (signal.aborted) {
          yield* new PlaceRefused({
            message: "This Cursor operation was canceled.",
          })
          return
        }
        const answer = yield* placeCall(placeId, toolName, operation)
        yield* answered(answer, kind, placeId)
      }).pipe(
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
        ).pipe(Effect.mapError(failedRead)),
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
            if (signal.aborted) {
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
            if (
              chunk.bytes === undefined ||
              (!chunk.bytes.byteLength && offset < chunk.size)
            ) {
              return yield* new PlaceRefused({
                message: "The Place returned incomplete file contents.",
              })
            }
            if (limit === undefined && chunk.size > MAX_PLACE_READ_BYTES) {
              return yield* new PlaceRefused({
                message: `File ${path} is ${chunk.size} bytes, larger than the ${MAX_PLACE_READ_BYTES}-byte limit. Use run() to inspect slices.`,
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
      write: (path, bytes) =>
        changing(
          call.name,
          { kind: "file.write", path, content: Base64.encode(bytes) },
          "file.write",
        ),
      remove: (path) =>
        changing("delete", { kind: "file.remove", path }, "file.remove"),
    }
  }

  return Effect.runPromise(
    Effect.gen(function* () {
      const opened = yield* placeCall(place, "session", { kind: "session" })
      const root = (yield* answered(opened, "session", place)).folder
      const value = yield* runCursorFile(
        placeTree(place),
        root,
        call.name,
        args,
      )
      return {
        content: [
          {
            type: "text" as const,
            text: typeof value === "string" ? value : JSON.stringify(value),
          },
        ],
        details: {},
        isError: false,
      }
    }).pipe(
      Effect.catch((reason) => {
        if (reason._tag === "FileFailure" && reason.failure === "not_found")
          return Effect.succeed(
            workspaceRefusal(
              "Workspace file not found. Check the path and the selected Place.",
            ),
          )
        if (
          reason._tag === "FileFailure" &&
          reason.failure === "invalid_pattern"
        )
          return Effect.succeed(
            workspaceRefusal(
              "The search pattern is not a valid regular expression.",
            ),
          )
        if (
          /denied|forbidden|not allowed|read.only|permission/iu.test(
            reason.message,
          )
        )
          return Effect.succeed(
            workspaceRefusal(
              "Workspace access denied. Check the Folder and Place permissions.",
            ),
          )
        if (/interrupted|canceled/iu.test(reason.message))
          return Effect.succeed(
            workspaceRefusal(
              "The operation was interrupted. Check the effect before trying again.",
            ),
          )
        return Effect.succeed(
          workspaceRefusal(
            call.name === "edit"
              ? "The edit failed. Check the current text and path before trying again."
              : "The workspace operation failed. Check the arguments, path and selected Place.",
          ),
        )
      }),
    ),
  )
}

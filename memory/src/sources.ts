import { Effect, FileSystem, Path, Schema } from "effect"
import type { NoteInput } from "#memory/notes"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"

export const ImportSchema = Schema.Struct({
  source: Schema.String,
  directory: Schema.String,
  files: Schema.Array(Schema.String).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
})
type ImportRequest = Schema.Schema.Type<typeof ImportSchema>
type ImportedNote = {
  readonly note: NoteInput
  readonly label: string
  readonly refs: ReadonlyArray<string>
}
type MemorySource = {
  readonly id: string
  readonly scope?: "personal" | "space"
  readonly load: (
    request: ImportRequest,
  ) => Effect.Effect<
    ReadonlyArray<ImportedNote>,
    Error,
    FileSystem.FileSystem | Path.Path
  >
}

function codingAgentSource(id: "claude-code" | "codex"): MemorySource {
  return {
    id,
    scope: "personal",
    load: (request) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.realPath(request.directory)
        const notes: ImportedNote[] = []
        for (const file of request.files) {
          const target = path.resolve(root, file)
          const resolved = yield* fs.realPath(target)
          if (
            !resolved.startsWith(root + path.sep) ||
            !/\.(md|txt)$/iu.test(file)
          )
            return yield* Effect.fail(
              new Error(
                "A memory import reads only named text files inside its directory.",
              ),
            )
          const info = yield* fs.stat(resolved)
          if (info.type !== "File" || Number(info.size) > 65_536)
            return yield* Effect.fail(
              new Error("A memory import file must be at most 64 KiB."),
            )
          const text = yield* fs.readFileString(resolved)
          const name = Hex.encode(
            yield* (yield* Crypto.Crypto).digest(
              "SHA-256",
              new TextEncoder().encode(resolved),
            ),
          ).slice(0, 24)
          for (let offset = 0; offset < text.length; offset += 8_000)
            notes.push({
              note: {
                id: `${id}-${name}-${offset / 8_000 + 1}`,
                kind: "profile",
                aliases: [file],
                text: text.slice(offset, offset + 8_000),
              },
              label:
                id === "claude-code"
                  ? "Claude Code memory import"
                  : "Codex memory import",
              refs: [resolved],
            })
        }
        return notes
      }).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.mapError((cause) =>
          cause instanceof Error ? cause : new Error(String(cause)),
        ),
      ),
  }
}

export const memorySources = Effect.succeed(
  new Map(
    [codingAgentSource("claude-code"), codingAgentSource("codex")].map(
      (source) => [source.id, source] as const,
    ),
  ),
)

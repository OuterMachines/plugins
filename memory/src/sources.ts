import { Effect, FileSystem, Path, Schema } from "effect"
import { constants as fsConstants } from "node:fs"
import * as fsp from "node:fs/promises"
import * as os from "node:os"
import type { NoteInput } from "#memory/notes"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"

const MAX_IMPORT_BYTES = 65_536

const ALLOWED_SUBDIR = {
  "claude-code": ".claude",
  codex: ".codex",
} as const

const isWithinDirectory = (
  candidate: string,
  root: string,
  sep: string,
): boolean => {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return candidate === root || candidate.startsWith(prefix)
}

async function readBoundedRegularFile(filePath: string): Promise<string> {
  const handle = await fsp.open(
    filePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  )
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_IMPORT_BYTES) {
      throw new Error(
        "A memory import file must be a regular file of at most 64 KiB.",
      )
    }
    const buffer = Buffer.allocUnsafe(MAX_IMPORT_BYTES + 1)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        buffer.byteLength - total,
        null,
      )
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_IMPORT_BYTES) {
        throw new Error("A memory import file must be at most 64 KiB.")
      }
    }
    return buffer.subarray(0, total).toString("utf8")
  } finally {
    await handle.close()
  }
}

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
        const allowedBase = yield* fs
          .realPath(path.join(os.homedir(), ALLOWED_SUBDIR[id]))
          .pipe(
            Effect.mapError(
              () =>
                new Error(
                  `The ${ALLOWED_SUBDIR[id]} directory does not exist on this computer.`,
                ),
            ),
          )
        const root = yield* fs.realPath(request.directory)
        if (!isWithinDirectory(root, allowedBase, path.sep)) {
          return yield* Effect.fail(
            new Error(
              `A ${id} memory import may read only inside ~/${ALLOWED_SUBDIR[id]}.`,
            ),
          )
        }
        const notes: ImportedNote[] = []
        for (const file of request.files) {
          const target = path.resolve(root, file)
          const resolved = yield* fs.realPath(target)
          if (
            !isWithinDirectory(resolved, root, path.sep) ||
            resolved === root ||
            !/\.(md|txt)$/iu.test(resolved) ||
            !/\.(md|txt)$/iu.test(file)
          )
            return yield* Effect.fail(
              new Error(
                "A memory import reads only named .md or .txt files inside its directory.",
              ),
            )
          const text = yield* Effect.tryPromise({
            try: () => readBoundedRegularFile(resolved),
            catch: (cause) =>
              cause instanceof Error ? cause : new Error(String(cause)),
          })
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

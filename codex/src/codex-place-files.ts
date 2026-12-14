import type { ExecutorOwnFile, ExecutorPorts } from "@outer/processor/executor"
import type { PlaceOperation } from "@outer/services/place"
import { MESSAGE_FILES_DIRECTORY } from "@outer/gate/contracts/message-send"
import { Effect, FileSystem, Path, Scope } from "effect"
import * as Base64 from "effect/encoding/Base64"

const CODEX_OWN_SKILLS = "skills/codex"
export const CODEX_SKILLS_DIRECTORY = `${MESSAGE_FILES_DIRECTORY}/${CODEX_OWN_SKILLS}`
const CODEX_PLACE_FILES_TOOL = "codex_place_files"

type CodexPlacedSkill = {
  readonly local: string
  readonly name: string
  readonly file: string
}

export function codexSkillInPlace(
  pathApi: Path.Path,
  skillPath: string,
): CodexPlacedSkill {
  const local = pathApi.dirname(skillPath)
  return {
    local,
    name: pathApi.basename(local),
    file: pathApi.basename(skillPath),
  }
}

function placeCall(
  places: NonNullable<ExecutorPorts["places"]>,
  placeId: string,
  operation: PlaceOperation,
) {
  return Effect.tryPromise(() =>
    places.call({
      placeId,
      toolCallId: `codex-place-files:${crypto.randomUUID()}`,
      toolName: CODEX_PLACE_FILES_TOOL,
      operation,
    }),
  ).pipe(
    Effect.map((result) => (result.ok ? result.answer : undefined)),
    Effect.orElseSucceed(() => undefined),
  )
}

const skillFiles = (skills: ReadonlyArray<CodexPlacedSkill>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const pathApi = yield* Path.Path
    const files: Array<ExecutorOwnFile> = []
    for (const skill of skills) {
      const names = yield* fileSystem.readDirectory(skill.local, {
        recursive: true,
      })
      for (const name of [...names].sort()) {
        const local = pathApi.join(skill.local, name)
        const info = yield* fileSystem.stat(local)
        if (info.type !== "File") continue
        files.push({
          path: `${CODEX_OWN_SKILLS}/${skill.name}/${name}`,
          bytes: yield* fileSystem.readFile(local),
          executable: (info.mode & 0o111) !== 0,
        })
      }
    }
    return files
  })

export function holdCodexSkills(input: {
  readonly holdSkills: ExecutorPorts["holdSkills"]
  readonly keepOwnFiles: ExecutorPorts["keepOwnFiles"]
  readonly skills: ReadonlyArray<CodexPlacedSkill>
  readonly log: (message: string) => void
  readonly scope: Scope.Scope
}): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    if (input.skills.length === 0) return
    const hold = input.holdSkills
    const held = new Set(
      hold === undefined
        ? []
        : yield* Effect.tryPromise(() =>
            hold({
              harness: "codex",
              skills: input.skills.map((skill) => ({
                name: skill.name,
                folder: skill.local,
                file: skill.file,
              })),
            }),
          ),
    )
    const unheld = input.skills.filter((skill) => !held.has(skill.name))
    const keep = input.keepOwnFiles
    if (unheld.length === 0) return
    input.log(
      `Codex's skills ${unheld.map((skill) => skill.name).join(", ")} are in a folder this computer's Gateway cannot read, so they are copied among this Task's own files in ${CODEX_SKILLS_DIRECTORY}.`,
    )
    if (keep === undefined) return
    yield* skillFiles(unheld).pipe(
      Effect.flatMap((files) => Effect.tryPromise(() => keep(files))),
      Effect.flatMap((kept) =>
        kept
          ? Effect.void
          : Effect.sync(() =>
              input.log(
                `Codex's skills were not kept among this Task's own files, so a SKILL.md Codex is told of may be missing from ${CODEX_SKILLS_DIRECTORY}.`,
              ),
            ),
      ),
      Effect.catch((cause) =>
        Effect.sync(() =>
          input.log(
            `Codex's skills could not be kept among this Task's own files: ${cause.message}`,
          ),
        ),
      ),
      Effect.forkIn(input.scope),
    )
  }).pipe(
    Effect.catch((cause) =>
      Effect.sync(() =>
        input.log(
          `Codex's skills could not be held for this Task's own files: ${cause.message}`,
        ),
      ),
    ),
  )
}

export function keepGeneratedImageInPlace(input: {
  readonly places: NonNullable<ExecutorPorts["places"]>
  readonly placeId: string
  readonly saved: string
}): Effect.Effect<
  string | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const pathApi = yield* Path.Path
    const session = yield* placeCall(input.places, input.placeId, {
      kind: "session",
    })
    if (session?.kind !== "session") return undefined
    const kept = `${MESSAGE_FILES_DIRECTORY}/${pathApi.basename(input.saved)}`
    const bytes = yield* fileSystem.readFile(input.saved)
    const answer = yield* placeCall(input.places, input.placeId, {
      kind: "file.write",
      path: `${session.folder}/${kept}`,
      content: Base64.encode(bytes),
    })
    return answer?.kind === "file.write" ? kept : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))
}

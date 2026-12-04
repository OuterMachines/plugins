import type { GitText } from "@outer/plugin-helpers/git-commit-on-disk"
import {
  type CopyLens,
  gitAcceptsRefName,
  placeInTaskCopy,
  readInTaskCopy,
  type TaskCopyRepository,
  TaskCopyRefused,
} from "@outer/plugin-helpers/task-copy-git"
import { mergeLines } from "@outer/services/line-merge"
import {
  removeTaskCopyEntry,
  taskCopyEntry,
} from "@outer/services/sandbox/task-copy-entry"
import { Effect, FileSystem, Option, Path } from "effect"

const FETCHED_REFS = "refs/remotes/outer/"
const ABSENT_MODE = "000000"
const LINE_MERGED_MODES = new Set(["100644", "100755"])

type GitFed<E, R> = (input: {
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: Uint8Array
  readonly untimed?: boolean
}) => Effect.Effect<string, E, R>

type GitBytes<E, R> = (
  args: ReadonlyArray<string>,
) => Effect.Effect<Uint8Array, E, R>

type ChangedEntry = {
  readonly path: string
  readonly from: { readonly mode: string; readonly oid: string }
  readonly to: { readonly mode: string; readonly oid: string }
}

function changedEntries(listed: string) {
  const fields = listed.split("\0").filter((field) => field !== "")
  const entries: Array<ChangedEntry> = []
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [fromMode = "", toMode = "", fromOid = "", toOid = ""] = fields[
      at
    ]!.replace(/^:/u, "").split(" ")
    entries.push({
      path: fields[at + 1]!,
      from: { mode: fromMode, oid: fromOid },
      to: { mode: toMode, oid: toOid },
    })
  }
  return entries
}

export function namesChangedBetween<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
  readonly from: string
  readonly to: string
}) {
  return input
    .git({
      args: [
        "--no-replace-objects",
        "--git-dir",
        input.gitDir,
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        input.from,
        input.to,
      ],
    })
    .pipe(
      Effect.map((listed) => listed.split("\0").filter((name) => name !== "")),
    )
}

export function carriedBaseTree<E, R>(input: {
  readonly git: GitFed<E, R>
  readonly gitBytes: GitBytes<E, R>
  readonly gitDir: string
  readonly scratch: string
  readonly from: string
  readonly to: string
  readonly base: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const inCustody = ["--no-replace-objects", "--git-dir", input.gitDir]
    const [fromTree = "", toTree = "", baseTree = ""] = (yield* input.git({
      args: [
        ...inCustody,
        "rev-parse",
        `${input.from}^{tree}`,
        `${input.to}^{tree}`,
        `${input.base}^{tree}`,
      ],
    })).split("\n")
    if (fromTree === baseTree || toTree === baseTree) return toTree
    const changed = (tree: string) =>
      input
        .git({
          args: [
            ...inCustody,
            "diff-tree",
            "-r",
            "-z",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            fromTree,
            tree,
          ],
        })
        .pipe(Effect.map(changedEntries))
    const [edited, moved] = yield* Effect.all([
      changed(baseTree),
      changed(toTree),
    ])
    const movedAt = new Map(moved.map((entry) => [entry.path, entry]))
    const blob = (oid: string) =>
      input.gitBytes([...inCustody, "cat-file", "blob", oid])
    const lines: Array<string> = []
    for (const entry of edited) {
      const beside = movedAt.get(entry.path)
      if (beside === undefined) {
        lines.push(
          entry.to.mode === ABSENT_MODE
            ? `0 ${"0".repeat(entry.to.oid.length)}\t${entry.path}`
            : `${entry.to.mode} ${entry.to.oid}\t${entry.path}`,
        )
        continue
      }
      if (
        ![entry.to.mode, beside.to.mode].every((mode) =>
          LINE_MERGED_MODES.has(mode),
        )
      )
        continue
      const merged = mergeLines({
        base:
          entry.from.mode === ABSENT_MODE ? null : yield* blob(entry.from.oid),
        ours: yield* blob(entry.to.oid),
        theirs: yield* blob(beside.to.oid),
      })
      if (merged.kind !== "merged" || merged.bytes === null) continue
      const oid = yield* input.git({
        args: [...inCustody, "hash-object", "-w", "--stdin"],
        stdin: merged.bytes,
      })
      lines.push(`${beside.to.mode} ${oid}\t${entry.path}`)
    }
    if (lines.length === 0) return toTree
    return yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({
        directory: input.scratch,
        prefix: "carried-base-",
      }),
      (scratch) =>
        Effect.gen(function* () {
          const env = { GIT_INDEX_FILE: path.join(scratch, "index") }
          yield* input.git({ env, args: [...inCustody, "read-tree", toTree] })
          yield* input.git({
            env,
            args: [
              ...inCustody,
              "update-index",
              "-z",
              "--replace",
              "--index-info",
            ],
            stdin: new TextEncoder().encode(`${lines.join("\0")}\0`),
          })
          return yield* input.git({ env, args: [...inCustody, "write-tree"] })
        }),
      (scratch) =>
        fileSystem.remove(scratch, { recursive: true }).pipe(Effect.ignore),
    )
  })
}

export function packedIntoTaskCopy<E, R>(input: {
  readonly copy: TaskCopyRepository
  readonly lens: CopyLens
  readonly gitDir: string
  readonly want: ReadonlyArray<string>
  readonly have: ReadonlyArray<string>
  readonly git: GitFed<E, R>
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const held =
      input.have.length === 0
        ? []
        : (yield* input.git({
            args: [
              "--no-replace-objects",
              "--git-dir",
              input.gitDir,
              "cat-file",
              "--batch-check=%(objecttype)",
            ],
            stdin: new TextEncoder().encode(
              input.have.map((commit) => `${commit}\n`).join(""),
            ),
          })).split("\n")
    const named = path.join(input.lens.gitDir, "pulled")
    const pack = yield* input.git({
      untimed: true,
      args: ["--git-dir", input.gitDir, "pack-objects", "--revs", "-q", named],
      stdin: new TextEncoder().encode(
        [
          ...input.want,
          ...input.have.flatMap((commit, index) =>
            held[index] === "commit" ? [`^${commit}`] : [],
          ),
        ]
          .map((line) => `${line}\n`)
          .join(""),
      ),
    })
    for (const suffix of ["pack", "idx"])
      yield* placeInTaskCopy(
        input.copy,
        `objects/pack/pack-${pack}.${suffix}`,
        yield* fileSystem.readFile(`${named}-${pack}.${suffix}`),
      )
  })
}

function refRefused(message: string) {
  return new TaskCopyRefused({ message })
}

function loosenedRef(copy: TaskCopyRepository, ref: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (yield* fileSystem.exists(path.join(copy.gitDir, "reftable")))
      return yield* Effect.fail(
        refRefused(
          "The copy's Git repository keeps its refs in a reftable, which Outer does not write, so no commit was named in it.",
        ),
      )
    if (!gitAcceptsRefName(ref))
      return yield* Effect.fail(
        refRefused(`Git does not accept ${ref} as a name for a commit.`),
      )
    const relative = `${copy.gitPath}/${ref}`
    const there = yield* taskCopyEntry({ root: copy.root, relative }).pipe(
      Effect.mapError((cause) => refRefused(cause.message)),
    )
    if (there.state === "directory")
      yield* removeTaskCopyEntry({ root: copy.root, relative }).pipe(
        Effect.mapError((cause) => refRefused(cause.message)),
      )
    return yield* Effect.void
  })
}

export function refPlacedInTaskCopy(input: {
  readonly copy: TaskCopyRepository
  readonly ref: string
  readonly commit: string
}) {
  return Effect.gen(function* () {
    const held = yield* readInTaskCopy(input.copy, input.ref).pipe(
      Effect.orElseSucceed(() => Option.none<Uint8Array>()),
    )
    if (
      Option.isSome(held) &&
      new TextDecoder().decode(held.value).trim() === input.commit
    )
      return false
    yield* loosenedRef(input.copy, input.ref)
    yield* placeInTaskCopy(
      input.copy,
      input.ref,
      new TextEncoder().encode(`${input.commit}\n`),
    )
    return true
  })
}

export function fetchedRef(name: string) {
  return `${FETCHED_REFS}${name}`
}

export function fetchedRefRemoved(copy: TaskCopyRepository, name: string) {
  return removeTaskCopyEntry({
    root: copy.root,
    relative: `${copy.gitPath}/${fetchedRef(name)}`,
  }).pipe(
    Effect.map((held) => held.state !== "missing"),
    Effect.mapError((cause) => refRefused(cause.message)),
  )
}

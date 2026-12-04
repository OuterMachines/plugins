import {
  FOLDER_SETTLEMENT_MAX_EARLIER_ONLY_PATHS,
  FOLDER_SETTLEMENT_MAX_HISTORY_COMMITS,
  type FolderSettlementHeldBackReason,
} from "@outer/gate/contracts/space-folders"
import {
  FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES,
  FolderSettlementHistorySchema,
  settlementSummaryBudget,
  type FolderFileChange,
  type FolderSettlementChangeSet,
  type FolderSettlementHistory,
  type FolderTextDiff,
} from "@outer/services/folder-kind"
import { CryptoHasher } from "bun"
import { Effect, Option, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

export type HistoryGit<E, R> = (
  args: ReadonlyArray<string>,
  stdin?: Uint8Array,
) => Effect.Effect<string, E, R>

type EarlierVersion = {
  readonly commit: string
  readonly entry: string | null
}

type EarlierPath = {
  readonly path: string
  readonly baseEntry: string | null
  readonly versions: ReadonlyArray<EarlierVersion>
}

export type CarriedHistoryScan = {
  readonly commitCount: number
  readonly commits: ReadonlyArray<{
    readonly commit: string
    readonly subject: string
  }> | null
  readonly earlierOnlyCount: number | null
  readonly earlierOnly: ReadonlyArray<EarlierPath> | null
  readonly touchesLeftOut: boolean
}

export type CarriedHistoryLanding = "commits" | "commits_if_rebased"

export const CARRIED_HISTORY_COMMITS_MAX =
  FOLDER_SETTLEMENT_MAX_HISTORY_COMMITS - 1
const CANDIDATE_PATHS_MAX = 20_000
const PATCH_READ_BYTES = 2 * 1024 * 1024
const TREE_PATHS_PER_READ = 500
const TREE_PATH_BYTES_PER_READ = 64 * 1024
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const ABSENT_OBJECT = /^0+$/u
const FILES_CHANGED = /^\s*(\d+) files? changed/u
const READING = ["--no-replace-objects"]

export function carriedHistoryFits(scan: CarriedHistoryScan) {
  return (
    scan.commits !== null && scan.earlierOnly !== null && !scan.touchesLeftOut
  )
}

export function heldBackReason(
  scan: CarriedHistoryScan,
): FolderSettlementHeldBackReason {
  return scan.touchesLeftOut ? "left_out_folders" : "too_big"
}

function listedNames(history: FolderSettlementHistory) {
  return JSON.stringify([
    history.commits,
    history.earlierOnly.map((change) => change.path),
    history.earlierOnlyTextDiffs.map((diff) => diff.path),
  ])
}

export function carriedHistoryHeldBack<E, R>(input: {
  readonly git: HistoryGit<E, R>
  readonly scan: CarriedHistoryScan
  readonly base: string
}) {
  return Effect.gen(function* () {
    if (!carriedHistoryFits(input.scan)) return heldBackReason(input.scan)
    const listed = yield* carriedHistory({
      git: input.git,
      scan: input.scan,
      base: input.base,
      landsAs: "commits",
      maxBytes: 0,
      fullBytesLeft: 0,
    }).pipe(Effect.option)
    if (Option.isNone(listed)) return "unlistable_paths" as const
    const listing = listed.value
    const decoded = Schema.decodeUnknownOption(FolderSettlementHistorySchema)(
      listing,
    )
    return Option.isSome(decoded) &&
      listedNames(decoded.value) === listedNames(listing)
      ? null
      : ("unlistable_paths" as const)
  })
}

function objectOf(entry: string | null) {
  return entry === null ? null : (entry.split(" ")[1] ?? null)
}

function underAny(path: string, folders: ReadonlyArray<string>) {
  return folders.some(
    (folder) => path === folder || path.startsWith(`${folder}/`),
  )
}

function treeEntries<E, R>(
  git: HistoryGit<E, R>,
  revision: string,
  paths: ReadonlyArray<string>,
) {
  return Effect.gen(function* () {
    const entries = new Map<string, string>()
    const batches: Array<Array<string>> = []
    let batchBytes = 0
    for (const path of paths) {
      const bytes = Buffer.byteLength(path) + 1
      const last = batches.at(-1)
      if (
        last === undefined ||
        last.length >= TREE_PATHS_PER_READ ||
        batchBytes + bytes > TREE_PATH_BYTES_PER_READ
      ) {
        batches.push([path])
        batchBytes = bytes
      } else {
        last.push(path)
        batchBytes += bytes
      }
    }
    for (const batch of batches) {
      const output = yield* git([
        ...READING,
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        revision,
        "--",
        ...batch,
      ])
      for (const record of output.split("\0")) {
        const tab = record.indexOf("\t")
        if (tab === -1) continue
        const [mode = "", , object = ""] = record.slice(0, tab).split(" ")
        entries.set(record.slice(tab + 1), `${mode} ${object}`)
      }
    }
    return entries
  })
}

const KEPT_SCANS = 32

type ScannedHistory = CarriedHistoryScan & {
  readonly touched: ReadonlyArray<string>
}

const keptScans = new Map<string, ScannedHistory>()

export function carriedHistoryScan<E, R>(input: {
  readonly git: HistoryGit<E, R>
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
  readonly base: string
  readonly final: string
  readonly leftOut?: ReadonlyArray<string>
}) {
  const key = JSON.stringify([
    input.heads,
    input.excluded,
    input.base,
    input.final,
  ])
  const leftOut = input.leftOut ?? []
  const withLeftOut = (scan: ScannedHistory): CarriedHistoryScan => ({
    commitCount: scan.commitCount,
    commits: scan.commits,
    earlierOnlyCount: scan.earlierOnlyCount,
    earlierOnly: scan.earlierOnly,
    touchesLeftOut: scan.touched.some((path) => underAny(path, leftOut)),
  })
  const kept = keptScans.get(key)
  if (kept !== undefined) return Effect.succeed(withLeftOut(kept))
  return scannedHistory(input).pipe(
    Effect.catch(() =>
      Effect.succeed<ScannedHistory>({
        commitCount: 0,
        commits: null,
        earlierOnlyCount: null,
        earlierOnly: null,
        touchesLeftOut: false,
        touched: [],
      }),
    ),
    Effect.tap((scan) =>
      Effect.sync(() => {
        keptScans.set(key, scan)
        for (const [oldest] of keptScans) {
          if (keptScans.size <= KEPT_SCANS) break
          keptScans.delete(oldest)
        }
      }),
    ),
    Effect.map(withLeftOut),
  )
}

function scannedHistory<E, R>(input: {
  readonly git: HistoryGit<E, R>
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
  readonly base: string
  readonly final: string
}) {
  return Effect.gen(function* () {
    const range = [...input.heads, "--not", ...input.excluded]
    const commitCount = Number.parseInt(
      yield* input.git([...READING, "rev-list", "--count", ...range]),
      10,
    )
    const unshown = (
      count: number,
      commits: CarriedHistoryScan["commits"],
    ): ScannedHistory => ({
      commitCount: count,
      commits,
      earlierOnlyCount: null,
      earlierOnly: null,
      touchesLeftOut: false,
      touched: [],
    })
    if (!Number.isSafeInteger(commitCount) || commitCount === 0)
      return {
        commitCount: 0,
        commits: [],
        earlierOnlyCount: 0,
        earlierOnly: [],
        touchesLeftOut: false,
        touched: [],
      } satisfies ScannedHistory
    if (commitCount > CARRIED_HISTORY_COMMITS_MAX)
      return unshown(commitCount, null)
    const commits = (yield* input.git([
      ...READING,
      "log",
      "--topo-order",
      "--reverse",
      "--format=%H%x1f%s",
      ...range,
    ]))
      .split("\n")
      .flatMap((line) => {
        const [commit = "", ...subject] = line.split("\u001f")
        return OBJECT_ID.test(commit)
          ? [{ commit, subject: subject.join("\u001f").slice(0, 4096) }]
          : []
      })
    const touchedCount = (yield* input.git([
      ...READING,
      "log",
      "--no-renames",
      "-m",
      "--format=%x00",
      "--shortstat",
      ...range,
    ]))
      .split("\n")
      .reduce(
        (total, line) =>
          total + Number.parseInt(FILES_CHANGED.exec(line)?.[1] ?? "0", 10),
        0,
      )
    if (touchedCount > CANDIDATE_PATHS_MAX) return unshown(commitCount, commits)
    const touched = yield* input.git(
      [
        ...READING,
        "diff-tree",
        "--stdin",
        "-r",
        "-m",
        "--root",
        "-z",
        "--no-renames",
        "--no-abbrev",
        "--raw",
      ],
      Buffer.from(`${commits.map((entry) => entry.commit).join("\n")}\n`),
    )
    const candidates = new Map<string, Array<EarlierVersion>>()
    const fields = touched.split("\0")
    let current = ""
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index]!
      if (field.startsWith(":")) {
        const path = fields[index + 1]
        index += 1
        if (path === undefined || path === "") continue
        const [, mode = "", , object = ""] = field.split(" ")
        const entry = ABSENT_OBJECT.test(object) ? null : `${mode} ${object}`
        const versions = candidates.get(path) ?? []
        if (versions.at(-1)?.entry !== entry)
          versions.push({ commit: current, entry })
        candidates.set(path, versions)
      } else if (OBJECT_ID.test(field.trim())) current = field.trim()
    }
    if (candidates.size > CANDIDATE_PATHS_MAX)
      return unshown(commitCount, commits)
    const paths = [...candidates.keys()]
    const [base, final] = yield* Effect.all(
      [
        treeEntries(input.git, input.base, paths),
        treeEntries(input.git, input.final, paths),
      ],
      { concurrency: 2 },
    )
    const earlier: Array<EarlierPath> = []
    for (const [path, versions] of candidates) {
      const baseEntry = base.get(path) ?? null
      const finalEntry = final.get(path) ?? null
      const seen = new Set<string | null>()
      const differing = versions.filter((version) => {
        if (
          version.entry === baseEntry ||
          version.entry === finalEntry ||
          seen.has(version.entry)
        )
          return false
        seen.add(version.entry)
        return true
      })
      if (differing.length > 0)
        earlier.push({ path, baseEntry, versions: differing })
    }
    earlier.sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )
    return {
      commitCount,
      commits,
      earlierOnlyCount: earlier.length,
      earlierOnly:
        earlier.length > FOLDER_SETTLEMENT_MAX_EARLIER_ONLY_PATHS
          ? null
          : earlier,
      touchesLeftOut: false,
      touched: paths,
    } satisfies ScannedHistory
  })
}

function objectSizes<E, R>(
  git: HistoryGit<E, R>,
  objects: ReadonlyArray<string>,
) {
  if (objects.length === 0) return Effect.succeed(new Map<string, number>())
  return git(
    [...READING, "cat-file", "--batch-check"],
    Buffer.from(`${[...new Set(objects)].join("\n")}\n`),
  ).pipe(
    Effect.map((output) => {
      const sizes = new Map<string, number>()
      for (const line of output.split("\n")) {
        const [object, type, size] = line.split(" ")
        const value = Number.parseInt(size ?? "", 10)
        if (
          object !== undefined &&
          type === "blob" &&
          Number.isSafeInteger(value)
        )
          sizes.set(object, value)
      }
      return sizes
    }),
  )
}

function sectionsAt<E, R>(
  git: HistoryGit<E, R>,
  base: string,
  commit: string,
  paths: ReadonlyArray<string>,
) {
  return Effect.gen(function* () {
    const diffArgs = [
      ...READING,
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=all",
      "--no-renames",
    ]
    const listed = (yield* git([
      ...diffArgs,
      "--raw",
      "--no-abbrev",
      "-z",
      base,
      commit,
      "--",
      ...paths,
    ]))
      .split("\0")
      .filter(Boolean)
    const entries: Array<{ readonly path: string; readonly sections: number }> =
      []
    for (let index = 0; index + 1 < listed.length; index += 2)
      entries.push({
        path: listed[index + 1]!,
        sections:
          listed[index]!.split(" ")[4]?.startsWith("T") === true ? 2 : 1,
      })
    const patch = yield* git([
      ...diffArgs,
      "--no-color",
      base,
      commit,
      "--",
      ...paths,
    ])
    const sections: Array<Array<string>> = []
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ") || sections.length === 0)
        sections.push([line])
      else sections.at(-1)!.push(line)
    }
    const byPath = new Map<string, string>()
    if (
      sections.length !==
      entries.reduce((count, entry) => count + entry.sections, 0)
    )
      return byPath
    let next = 0
    for (const entry of entries) {
      const taken = sections.slice(next, next + entry.sections)
      next += taken.length
      byPath.set(entry.path, taken.flat().join("\n").trim())
    }
    return byPath
  })
}

const encodedLength = (value: string) =>
  Buffer.byteLength(JSON.stringify(value))

const HISTORY_FRAME_BYTES = 4096

export function historyBytesLeft(changeSet: FolderSettlementChangeSet) {
  return (
    FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES -
    Buffer.byteLength(JSON.stringify(changeSet)) -
    HISTORY_FRAME_BYTES
  )
}

type ChangedPath = {
  readonly path: string
  readonly status: FolderFileChange["status"]
}

type ChangedPathList = {
  pathCount?: number
  pathListFiles?: ReadonlyArray<string>
}

export const PATH_LIST_FOLDER = "path-lists"
const PATH_LIST_PART_BYTES = 8 * 1024 * 1024

export function changedPathList(input: {
  readonly paths: ReadonlyArray<ChangedPath>
  readonly listed: number
  readonly custody: string | undefined
  readonly key: string
}) {
  return Effect.gen(function* () {
    const list: ChangedPathList = {}
    if (input.paths.length <= input.listed) return list
    list.pathCount = input.paths.length
    if (input.custody === undefined) return list
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const parts: Array<Array<string>> = [[]]
    let partBytes = 0
    for (const entry of input.paths) {
      const encoded = JSON.stringify({ path: entry.path, status: entry.status })
      const bytes = Buffer.byteLength(encoded) + 1
      if (
        partBytes + bytes > PATH_LIST_PART_BYTES &&
        parts.at(-1)!.length > 0
      ) {
        parts.push([])
        partBytes = 0
      }
      parts.at(-1)!.push(encoded)
      partBytes += bytes
    }
    const name = new CryptoHasher("sha256").update(input.key).digest("hex")
    yield* fileSystem.makeDirectory(
      path.join(input.custody, PATH_LIST_FOLDER),
      {
        recursive: true,
      },
    )
    const files = parts.map(
      (_, index) => `${PATH_LIST_FOLDER}/${name}-${index}.json`,
    )
    yield* Effect.forEach(
      parts,
      (part, index) =>
        fileSystem.writeFileString(
          path.join(input.custody ?? "", files[index]!),
          `[${part.join(",")}]`,
        ),
      { discard: true },
    )
    list.pathListFiles = files
    return list
  }).pipe(
    Effect.catch(() =>
      Effect.succeed<ChangedPathList>(
        input.paths.length <= input.listed
          ? {}
          : { pathCount: input.paths.length },
      ),
    ),
  )
}

function listedHistoryBytes(history: FolderSettlementHistory) {
  return Buffer.byteLength(JSON.stringify(history))
}

function unrendered(path: string): FolderTextDiff {
  return {
    path,
    disposition: "failed",
    beforeText: null,
    afterText: null,
    unifiedDiff: null,
    fullDiffArtifactId: null,
  }
}

export function carriedHistory<E, R>(input: {
  readonly git: HistoryGit<E, R>
  readonly scan: CarriedHistoryScan
  readonly base: string
  readonly landsAs: CarriedHistoryLanding
  readonly maxBytes: number
  readonly fullBytesLeft: number
  readonly landing?: { readonly commit: string; readonly subject: string }
}) {
  return Effect.gen(function* () {
    const { scan } = input
    if (scan.commits === null || scan.earlierOnly === null)
      return heldBackHistory({ ...scan, reason: heldBackReason(scan) })
    const earlier = scan.earlierOnly
    const sizes = yield* objectSizes(
      input.git,
      earlier.flatMap((entry) =>
        [entry.baseEntry, ...entry.versions.map((version) => version.entry)]
          .map(objectOf)
          .filter((object) => object !== null),
      ),
    )
    const sizeOf = (entry: string | null) => {
      const object = objectOf(entry)
      return object === null ? null : (sizes.get(object) ?? null)
    }
    const earlierOnly: Array<FolderFileChange> = earlier.map((entry) => {
      const last = entry.versions.at(-1)?.entry ?? null
      return {
        path: entry.path,
        status:
          entry.baseEntry === null
            ? "added"
            : last === null
              ? "deleted"
              : "modified",
        previousByteLength: sizeOf(entry.baseEntry),
        nextByteLength: sizeOf(last),
      }
    })
    const byCommit = new Map<string, Array<string>>()
    for (const entry of earlier)
      for (const version of entry.versions)
        byCommit.set(version.commit, [
          ...(byCommit.get(version.commit) ?? []),
          entry.path,
        ])
    const baseSize = new Map(
      earlier.map((entry) => [entry.path, sizeOf(entry.baseEntry) ?? 0]),
    )
    const versionSize = new Map(
      earlier.flatMap((entry) =>
        entry.versions.map((version) => [
          `${version.commit}\0${entry.path}`,
          sizeOf(version.entry) ?? 0,
        ]),
      ),
    )
    const listedBytes = listedHistoryBytes({
      landsAs: input.landsAs,
      commitCount: scan.commitCount + 1,
      commits:
        input.landing === undefined
          ? scan.commits
          : [...scan.commits, input.landing],
      earlierOnlyCount: earlierOnly.length,
      earlierOnly,
      earlierOnlyTextDiffs: earlier.map((entry) => unrendered(entry.path)),
    })
    const contentBytes = Math.max(0, input.fullBytesLeft - listedBytes)
    let patchBytesLeft = contentBytes
    const sectioned: Array<ReadonlyMap<string, string>> = []
    for (const entry of scan.commits) {
      const paths = byCommit.get(entry.commit)
      if (paths === undefined) continue
      const reads: Array<Array<string>> = []
      let readBytes = PATCH_READ_BYTES
      for (const path of paths) {
        const bytes =
          (baseSize.get(path) ?? 0) +
          (versionSize.get(`${entry.commit}\0${path}`) ?? 0)
        if (bytes > patchBytesLeft || bytes > PATCH_READ_BYTES) continue
        patchBytesLeft -= bytes
        if (readBytes + bytes > PATCH_READ_BYTES) {
          reads.push([])
          readBytes = 0
        }
        reads.at(-1)!.push(path)
        readBytes += bytes
      }
      for (const read of reads)
        sectioned.push(
          yield* sectionsAt(input.git, input.base, entry.commit, read).pipe(
            Effect.catch(() => Effect.succeed(new Map<string, string>())),
          ),
        )
    }
    const budget = settlementSummaryBudget({
      changes: earlierOnly,
      maxBytes: input.maxBytes,
    })
    let fullBytesLeft = contentBytes
    const earlierOnlyTextDiffs: Array<FolderTextDiff> = earlier.map((entry) => {
      const parts = sectioned.flatMap((sections) => {
        const section = sections.get(entry.path)
        return section === undefined ? [] : [section]
      })
      if (parts.length < entry.versions.length) return unrendered(entry.path)
      const unifiedDiff = parts.join("\n")
      const rendered = {
        path: entry.path,
        disposition: "rendered" as const,
        beforeText: null,
        afterText: null,
        unifiedDiff,
        fullDiffArtifactId: null,
      }
      const bytes = encodedLength(unifiedDiff)
      if (bytes > fullBytesLeft) return unrendered(entry.path)
      fullBytesLeft -= bytes
      if (budget.admits(rendered)) return rendered
      return Buffer.byteLength(unifiedDiff) <=
        FOLDER_SETTLEMENT_MAX_FULL_DIFF_BYTES
        ? {
            path: entry.path,
            disposition: "oversized",
            beforeText: null,
            afterText: null,
            unifiedDiff: null,
            fullDiffArtifactId: null,
            fullDiffContent: unifiedDiff,
          }
        : unrendered(entry.path)
    })
    const commits =
      input.landing === undefined ||
      scan.commits.some((entry) => entry.commit === input.landing?.commit)
        ? scan.commits
        : [...scan.commits, input.landing]
    return {
      landsAs: input.landsAs,
      commitCount: commits.length,
      commits,
      earlierOnlyCount: earlierOnly.length,
      earlierOnly,
      earlierOnlyTextDiffs,
    } satisfies FolderSettlementHistory
  })
}

export function heldBackHistory(input: {
  readonly commitCount: number
  readonly earlierOnlyCount: number | null
  readonly reason: FolderSettlementHeldBackReason
}): FolderSettlementHistory {
  return {
    landsAs: "one_commit",
    heldBackReason: input.reason,
    commitCount: input.commitCount,
    commits: [],
    earlierOnlyCount: input.earlierOnlyCount,
    earlierOnly: [],
    earlierOnlyTextDiffs: [],
  }
}

import {
  cloneFiles,
  cloneTree,
  volumeCanClone,
} from "@outer/services/clone-tree"
import { FOLDER_CHANGED_PATHS_MAX_BYTES } from "@outer/services/folder-kind"
import { CryptoHasher } from "bun"
import { readdir } from "node:fs/promises"
import { crc32, deflateSync, inflateSync as inflateWithin } from "node:zlib"
import { Effect, FileSystem, Option, Path } from "effect"

export type GitText<E, R> = (input: {
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
}) => Effect.Effect<string, E, R>

const LIFE_SIGN_SPACING = "10 seconds"

export function showingLife<A, E, R, E2, R2>(
  git: GitText<E2, R2>,
  work: Effect.Effect<A, E, R>,
) {
  return work.pipe(
    Effect.raceFirst(
      Effect.sleep(LIFE_SIGN_SPACING).pipe(
        Effect.andThen(git({ args: ["--version"] })),
        Effect.ignore,
        Effect.forever,
      ),
    ),
  )
}

function nestedCheckouts(folder: string, untracked: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* Effect.filter(
      untracked.filter((name) => name.endsWith("/")),
      (name) =>
        Effect.forEach([".git", ".jj"], (marker) =>
          fileSystem.exists(path.join(folder, name, marker)),
        ).pipe(Effect.map((found) => found.includes(true))),
    )
  })
}

function withoutFolderSlash(names: ReadonlyArray<string>) {
  return names.map((name) => name.replace(/\/$/u, ""))
}

export function leftOutOfEditCopy<E, R>(input: {
  readonly git: GitText<E, R>
  readonly folder: string
  readonly repository?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) {
  return Effect.gen(function* () {
    const listed = (extra: ReadonlyArray<string>) =>
      input
        .git({
          cwd: input.folder,
          ...(input.env === undefined ? {} : { env: input.env }),
          args: [
            ...(input.repository ?? []),
            "ls-files",
            "--others",
            "--exclude-standard",
            "--directory",
            "-z",
            ...extra,
          ],
        })
        .pipe(
          Effect.map((text) => text.split("\0").filter((name) => name !== "")),
        )
    const [ignored, untracked] = yield* Effect.all(
      [listed(["--ignored"]), listed([])],
      { concurrency: 2 },
    )
    const nested = yield* nestedCheckouts(input.folder, untracked)
    return withoutFolderSlash([...ignored, ...nested])
  })
}

export function gitFolderState<E, R>(input: {
  readonly git: GitText<E, R>
  readonly folder: string
}) {
  return Effect.gen(function* () {
    const fields = (yield* input.git({
      cwd: input.folder,
      args: [
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--ignored=matching",
        "--untracked-files=normal",
      ],
    })).split("\0")
    const ignored: Array<string> = []
    const untracked: Array<string> = []
    let changed = false
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index]!
      if (field === "") continue
      const code = field.slice(0, 2)
      const name = field.slice(3)
      if (code === "!!") ignored.push(name)
      else if (code === "??") untracked.push(name)
      else {
        changed = true
        if (code.includes("R") || code.includes("C")) index += 1
      }
    }
    const nested = yield* nestedCheckouts(input.folder, untracked)
    return {
      leftOut: withoutFolderSlash([...ignored, ...nested]),
      clean: !changed && untracked.length === nested.length,
    }
  })
}

export function zlibStream(bytes: Uint8Array, level?: 1) {
  return deflateSync(bytes, level === undefined ? {} : { level })
}

export function looseObjectPath(objects: string, oid: string) {
  return `${objects}/${oid.slice(0, 2)}/${oid.slice(2)}`
}

export function placeLooseObject(file: string, bytes: Uint8Array) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.dirname(file)
    yield* fileSystem.makeDirectory(directory, { recursive: true })
    const staged = `${directory}/tmp_obj_${crypto.randomUUID()}`
    yield* fileSystem.writeFile(staged, bytes, { mode: 0o444 })
    yield* fileSystem.rename(staged, file)
  })
}

export type GitIdentity = {
  readonly GIT_AUTHOR_NAME: string
  readonly GIT_AUTHOR_EMAIL: string
  readonly GIT_COMMITTER_NAME: string
  readonly GIT_COMMITTER_EMAIL: string
}

function zoneOf(date: Date) {
  const minutes = -date.getTimezoneOffset()
  const whole = Math.abs(minutes)
  const hours = String(Math.floor(whole / 60)).padStart(2, "0")
  const rest = String(whole % 60).padStart(2, "0")
  return `${minutes < 0 ? "-" : "+"}${hours}${rest}`
}

export function writeCommitObject(input: {
  readonly objects: string
  readonly tree: string
  readonly parents: ReadonlyArray<string>
  readonly identity: GitIdentity
  readonly message: string
  readonly at: Date
  readonly zone?: string
}) {
  return Effect.gen(function* () {
    const stamp = `${Math.floor(input.at.getTime() / 1000)} ${input.zone ?? zoneOf(input.at)}`
    const body = new TextEncoder().encode(
      [
        `tree ${input.tree}`,
        ...input.parents.map((parent) => `parent ${parent}`),
        `author ${input.identity.GIT_AUTHOR_NAME} <${input.identity.GIT_AUTHOR_EMAIL}> ${stamp}`,
        `committer ${input.identity.GIT_COMMITTER_NAME} <${input.identity.GIT_COMMITTER_EMAIL}> ${stamp}`,
        "",
        input.message.endsWith("\n") ? input.message : `${input.message}\n`,
      ].join("\n"),
    )
    return yield* writeCommitBody({ objects: input.objects, body })
  })
}

export function writeCommitBody(input: {
  readonly objects: string
  readonly body: Uint8Array
}) {
  return Effect.gen(function* () {
    const object = Buffer.concat([
      new TextEncoder().encode(`commit ${input.body.length}\0`),
      input.body,
    ])
    const oid = new CryptoHasher("sha1").update(object).digest("hex")
    yield* placeLooseObject(
      looseObjectPath(input.objects, oid),
      zlibStream(object),
    )
    return oid
  })
}

const PACKED_FROM_OBJECTS = 100
const PACKED_UP_TO_STORED_BYTES = 64 * 1024 * 1024
const PACKED_UP_TO_STORED_BYTES_PER_OBJECT = 4 * 1024
const PACKED_UP_TO_INFLATED_BYTES = 128 * 1024 * 1024
const PACK_OFFSET_LIMIT = 2 ** 31 - 1
const PACK_OBJECT_TYPES = new Map([
  ["commit", 1],
  ["tree", 2],
  ["blob", 3],
  ["tag", 4],
])

type CopiedObject = { readonly oid: string; readonly stored: Uint8Array }

function packEntry(stored: Uint8Array, inflatedBudget: number) {
  const inflated = inflateWithin(stored, { maxOutputLength: inflatedBudget })
  const headerEnd = inflated.indexOf(0)
  const [kind = "", size = ""] = new TextDecoder()
    .decode(inflated.subarray(0, Math.max(0, headerEnd)))
    .split(" ")
  const type = PACK_OBJECT_TYPES.get(kind)
  const length = Number(size)
  if (
    type === undefined ||
    headerEnd < 0 ||
    !Number.isSafeInteger(length) ||
    length !== inflated.length - headerEnd - 1
  )
    return null
  const header = [type * 16 + (length % 16)]
  for (
    let rest = Math.floor(length / 16);
    rest > 0;
    rest = Math.floor(rest / 128)
  ) {
    header[header.length - 1]! += 128
    header.push(rest % 128)
  }
  return {
    entry: Buffer.concat([
      Uint8Array.from(header),
      zlibStream(inflated.subarray(headerEnd + 1), 1),
    ]),
    inflated: inflated.length,
  }
}

function packOf(objects: ReadonlyArray<CopiedObject>) {
  const entries: Array<{
    readonly oid: string
    readonly offset: number
    readonly crc: number
  }> = []
  const head = Buffer.alloc(12)
  head.write("PACK", 0, "latin1")
  head.writeUInt32BE(2, 4)
  head.writeUInt32BE(objects.length, 8)
  const hasher = new CryptoHasher("sha1").update(head)
  const parts: Array<Uint8Array> = [head]
  let offset = head.length
  let inflatedBudget = PACKED_UP_TO_INFLATED_BYTES
  for (const object of objects) {
    if (inflatedBudget <= 0) return null
    const packed = packEntry(object.stored, inflatedBudget)
    if (packed === null) return null
    inflatedBudget -= packed.inflated
    if (offset + packed.entry.length > PACK_OFFSET_LIMIT) return null
    entries.push({ oid: object.oid, offset, crc: crc32(packed.entry) })
    hasher.update(packed.entry)
    parts.push(packed.entry)
    offset += packed.entry.length
  }
  const checksum = hasher.digest()
  const pack = Buffer.concat([...parts, checksum])
  const sorted = [...entries].sort((left, right) =>
    left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0,
  )
  const fanout = Buffer.alloc(256 * 4)
  for (let byte = 0, at = 0; byte < 256; byte += 1) {
    while (
      at < sorted.length &&
      Number.parseInt(sorted[at]!.oid.slice(0, 2), 16) <= byte
    )
      at += 1
    fanout.writeUInt32BE(at, byte * 4)
  }
  const names = Buffer.concat(
    sorted.map((entry) => Buffer.from(entry.oid, "hex")),
  )
  const crcs = Buffer.alloc(sorted.length * 4)
  const offsets = Buffer.alloc(sorted.length * 4)
  sorted.forEach((entry, index) => {
    crcs.writeUInt32BE(entry.crc >>> 0, index * 4)
    offsets.writeUInt32BE(entry.offset, index * 4)
  })
  const idxBody = Buffer.concat([
    Uint8Array.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
    fanout,
    names,
    crcs,
    offsets,
    checksum,
  ])
  const idx = Buffer.concat([
    idxBody,
    new CryptoHasher("sha1").update(idxBody).digest(),
  ])
  return { name: checksum.toString("hex"), pack, idx }
}

function placePack(
  objects: string,
  packed: NonNullable<ReturnType<typeof packOf>>,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = `${objects}/pack`
    yield* fileSystem.makeDirectory(directory, { recursive: true })
    for (const [suffix, bytes] of [
      ["pack", packed.pack],
      ["idx", packed.idx],
    ] as const) {
      const staged = `${directory}/tmp_${suffix}_${crypto.randomUUID()}`
      yield* fileSystem.writeFile(staged, bytes, { mode: 0o444 })
      yield* fileSystem.rename(
        staged,
        `${directory}/pack-${packed.name}.${suffix}`,
      )
    }
  })
}

function packedObjects(from: string, oids: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const objects = yield* Effect.forEach(
      oids,
      (oid) =>
        fileSystem
          .readFile(looseObjectPath(from, oid))
          .pipe(Effect.map((stored) => ({ oid, stored }))),
      { concurrency: 8 },
    )
    return yield* Effect.try(() => packOf(objects))
  }).pipe(Effect.orElseSucceed(() => null))
}

type ObjectCopy = {
  readonly from: string
  readonly to: string
  readonly objects: ReadonlyArray<string>
}

function copyLoose(input: ObjectCopy, oids: Iterable<string>) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const placed = yield* Effect.forEach(
      oids,
      (oid) =>
        Effect.gen(function* () {
          const target = looseObjectPath(input.to, oid)
          if (yield* fileSystem.exists(target)) return true
          const bytes = yield* fileSystem
            .readFile(looseObjectPath(input.from, oid))
            .pipe(Effect.option)
          if (Option.isNone(bytes)) return false
          yield* placeLooseObject(target, bytes.value)
          return true
        }),
      { concurrency: 8 },
    )
    return placed.every(Boolean)
  })
}

export function copyObjectsAsFetched(input: ObjectCopy) {
  return Effect.gen(function* () {
    const unique = new Set(input.objects)
    if (unique.size < PACKED_FROM_OBJECTS)
      return yield* copyLoose(input, unique)
    const fileSystem = yield* FileSystem.FileSystem
    const listed = yield* Effect.forEach(
      unique,
      (oid) =>
        Effect.gen(function* () {
          if (yield* fileSystem.exists(looseObjectPath(input.to, oid)))
            return { oid, stored: 0, held: true, found: true }
          const info = yield* fileSystem
            .stat(looseObjectPath(input.from, oid))
            .pipe(Effect.option)
          return Option.isSome(info)
            ? { oid, stored: Number(info.value.size), held: false, found: true }
            : { oid, stored: 0, held: false, found: false }
        }),
      { concurrency: 8 },
    )
    if (listed.some((object) => !object.found)) return false
    const copying = listed.flatMap((object) =>
      object.held ? [] : [object.oid],
    )
    const storedBytes = listed.reduce((sum, object) => sum + object.stored, 0)
    const packed =
      copying.length >= PACKED_FROM_OBJECTS &&
      storedBytes <=
        Math.min(
          PACKED_UP_TO_STORED_BYTES,
          copying.length * PACKED_UP_TO_STORED_BYTES_PER_OBJECT,
        )
        ? yield* packedObjects(input.from, copying)
        : null
    if (packed === null) return yield* copyLoose(input, copying)
    yield* placePack(input.to, packed)
    return true
  })
}

export function writeLooseRef(gitDir: string, ref: string, commit: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(gitDir, ref)
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true })
    const written = `${file}.${crypto.randomUUID()}.lock`
    yield* fileSystem.writeFileString(written, `${commit}\n`)
    yield* fileSystem.rename(written, file)
  })
}

export function changedPathsOnDisk<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
  readonly scratch: string
  readonly before: string
  readonly after: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({
        directory: input.scratch,
        prefix: "changed-paths-",
      }),
      (folder) =>
        Effect.gen(function* () {
          const listed = path.join(folder, "paths")
          yield* input.git({
            args: [
              "--git-dir",
              input.gitDir,
              "--no-replace-objects",
              "diff-tree",
              "-r",
              "-z",
              "--no-renames",
              "--name-only",
              `--output=${listed}`,
              input.before,
              input.after,
            ],
          })
          const { size } = yield* fileSystem.stat(listed)
          if (Number(size) > FOLDER_CHANGED_PATHS_MAX_BYTES)
            return {
              outcome: "unsupported" as const,
              message: `The names of the paths changed between the two versions take ${size} bytes, more than the ${FOLDER_CHANGED_PATHS_MAX_BYTES} Outer reads at once.`,
            }
          return {
            outcome: "listed" as const,
            paths: (yield* fileSystem.readFileString(listed))
              .split("\0")
              .filter((name) => name !== ""),
          }
        }),
      (folder) =>
        fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore),
    )
  })
}

export const RAW_TREE_DIFF_ARGS = [
  "diff-tree",
  "-r",
  "-t",
  "-z",
  "--no-renames",
  "--raw",
  "--no-abbrev",
] as const

export function rawTreeDiff(output: string) {
  const fields = output.split("\0").filter(Boolean)
  const diff = {
    paths: new Array<string>(),
    before: new Map<string, string | null>(),
    added: new Array<string>(),
    objects: new Array<string>(),
  }
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [beforeMode, afterMode, beforeObject, afterObject, status] =
      fields[index]!.split(" ")
    const path = fields[index + 1]!
    if (afterMode !== "040000" && beforeMode !== ":040000") {
      diff.paths.push(path)
      diff.before.set(
        path,
        beforeObject === undefined || /^0+$/u.test(beforeObject)
          ? null
          : beforeObject,
      )
    }
    if (status === "A") diff.added.push(path)
    if (
      afterObject !== undefined &&
      !/^0+$/u.test(afterObject) &&
      afterMode !== "160000"
    )
      diff.objects.push(afterObject)
  }
  return diff
}

export type GitIndexEntry = {
  readonly oid: string
  readonly stage: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

const INDEX_ENTRY_FIXED_BYTES = 62

export function readGitIndex(bytes: Uint8Array, wanted: ReadonlySet<string>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()
  if (bytes.byteLength < 12 || decoder.decode(bytes.subarray(0, 4)) !== "DIRC")
    return null
  const version = view.getUint32(4)
  if (version !== 2 && version !== 3) return null
  const entries = new Map<string, GitIndexEntry>()
  let unmerged = false
  let offset = 12
  for (let index = view.getUint32(8); index > 0; index -= 1) {
    const flags = view.getUint16(offset + 60)
    const stage = (flags >> 12) & 3
    if (stage !== 0) unmerged = true
    const nameAt =
      offset + INDEX_ENTRY_FIXED_BYTES + ((flags & 0x4000) === 0 ? 0 : 2)
    const nameEnd = bytes.indexOf(0, nameAt)
    if (nameEnd === -1) return null
    if (wanted.size > 0) {
      const path = decoder.decode(bytes.subarray(nameAt, nameEnd))
      if (wanted.has(path))
        entries.set(path, {
          oid: Buffer.from(bytes.subarray(offset + 40, offset + 60)).toString(
            "hex",
          ),
          stage,
          size: view.getUint32(offset + 36),
          ctimeMs:
            view.getUint32(offset) * 1000 +
            Math.floor(view.getUint32(offset + 4) / 1_000_000),
          mtimeMs:
            view.getUint32(offset + 8) * 1000 +
            Math.floor(view.getUint32(offset + 12) / 1_000_000),
        })
    }
    offset += (nameEnd - offset + 8) & ~7
  }
  return { entries, unmerged }
}

export type GitStagedEntry = {
  readonly path: string
  readonly mode: number
  readonly oid: string
}

export type GitCachedTree = {
  readonly oid: string | null
  readonly children: ReadonlyMap<string, GitCachedTree>
}

const INDEX_EXTENDED = 0x4000
const INDEX_INTENT_TO_ADD = 0x2000
const INDEX_TRAILER_BYTES = 20
const OID_BYTES = 20
const GITLINK_MODE = 0o160000
const TREE_MODE = "40000"

function exactName(bytes: Uint8Array) {
  const name = new TextDecoder().decode(bytes)
  return Buffer.from(name).equals(bytes) ? name : null
}

function asciiCount(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes)
  return /^-?\d+$/u.test(text) ? Number.parseInt(text, 10) : null
}

function cachedTrees(bytes: Uint8Array, start: number, end: number) {
  let at = start
  const node = (): { name: string; tree: GitCachedTree } | null => {
    const nameEnd = bytes.indexOf(0, at)
    const spaceAt = nameEnd === -1 ? -1 : bytes.indexOf(0x20, nameEnd + 1)
    const lineEnd = spaceAt === -1 ? -1 : bytes.indexOf(0x0a, spaceAt + 1)
    if (lineEnd === -1 || lineEnd >= end) return null
    const name = exactName(bytes.subarray(at, nameEnd))
    const entryCount = asciiCount(bytes.subarray(nameEnd + 1, spaceAt))
    const subtrees = asciiCount(bytes.subarray(spaceAt + 1, lineEnd))
    if (name === null || entryCount === null || subtrees === null) return null
    at = lineEnd + 1
    const oid =
      entryCount >= 0
        ? Buffer.from(bytes.subarray(at, at + OID_BYTES)).toString("hex")
        : null
    if (entryCount >= 0) at += OID_BYTES
    if (at > end) return null
    const children = new Map<string, GitCachedTree>()
    for (let index = 0; index < subtrees; index += 1) {
      const child = node()
      if (child === null) return null
      children.set(child.name, child.tree)
    }
    return { name, tree: { oid, children } }
  }
  return node()?.tree ?? null
}

function indexPrefixStrip(bytes: Uint8Array, start: number) {
  let at = start
  let byte = bytes[at] ?? 0
  let value = byte & 0x7f
  while ((byte & 0x80) !== 0) {
    at += 1
    byte = bytes[at] ?? 0
    value = ((value + 1) << 7) | (byte & 0x7f)
  }
  return { strip: value, nameAt: at + 1 }
}

function stagedWithoutIntents(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    bytes.byteLength < 12 + INDEX_TRAILER_BYTES ||
    new TextDecoder().decode(bytes.subarray(0, 4)) !== "DIRC"
  )
    return null
  const version = view.getUint32(4)
  if (version < 2 || version > 4) return null
  const staged = new Map<string, string>()
  const end = bytes.byteLength - INDEX_TRAILER_BYTES
  let offset = 12
  let previous = Buffer.alloc(0)
  for (let index = view.getUint32(8); index > 0; index -= 1) {
    if (offset + INDEX_ENTRY_FIXED_BYTES + 2 > end) return null
    const flags = view.getUint16(offset + 60)
    const extended = (flags & INDEX_EXTENDED) !== 0
    const intent =
      extended && (view.getUint16(offset + 62) & INDEX_INTENT_TO_ADD) !== 0
    const pathAt = offset + INDEX_ENTRY_FIXED_BYTES + (extended ? 2 : 0)
    const { strip, nameAt } =
      version === 4
        ? indexPrefixStrip(bytes, pathAt)
        : { strip: previous.byteLength, nameAt: pathAt }
    const nameEnd = bytes.indexOf(0, nameAt)
    if (nameEnd === -1 || nameEnd >= end) return null
    previous = Buffer.concat([
      previous.subarray(0, Math.max(0, previous.byteLength - strip)),
      bytes.subarray(nameAt, nameEnd),
    ])
    if (!intent)
      staged.set(
        `${(flags >> 12) & 3} ${previous.toString("latin1")}`,
        `${view.getUint32(offset + 24)} ${Buffer.from(bytes.subarray(offset + 40, offset + 60)).toString("hex")}`,
      )
    offset =
      version === 4 ? nameEnd + 1 : offset + ((nameEnd - offset + 8) & ~7)
  }
  return staged
}

export function onlyIntentsToAddDiffer(before: Uint8Array, after: Uint8Array) {
  const was = stagedWithoutIntents(before)
  const now = stagedWithoutIntents(after)
  return (
    was !== null &&
    now !== null &&
    was.size === now.size &&
    [...was].every(([entry, content]) => now.get(entry) === content)
  )
}

export function readGitIndexTree(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    bytes.byteLength < 12 + INDEX_TRAILER_BYTES ||
    new TextDecoder().decode(bytes.subarray(0, 4)) !== "DIRC"
  )
    return null
  const version = view.getUint32(4)
  if (version !== 2 && version !== 3) return null
  const entries = new Array<GitStagedEntry>()
  const extensionsEnd = bytes.byteLength - INDEX_TRAILER_BYTES
  let offset = 12
  for (let index = view.getUint32(8); index > 0; index -= 1) {
    if (offset + INDEX_ENTRY_FIXED_BYTES + 2 > extensionsEnd) return null
    const flags = view.getUint16(offset + 60)
    if (((flags >> 12) & 3) !== 0) return null
    const extended = (flags & INDEX_EXTENDED) !== 0
    if (
      extended &&
      (version !== 3 ||
        (view.getUint16(offset + 62) & INDEX_INTENT_TO_ADD) !== 0)
    )
      return null
    const nameAt = offset + INDEX_ENTRY_FIXED_BYTES + (extended ? 2 : 0)
    const nameEnd = bytes.indexOf(0, nameAt)
    if (nameEnd === -1 || nameEnd >= extensionsEnd) return null
    const path = exactName(bytes.subarray(nameAt, nameEnd))
    if (path === null) return null
    entries.push({
      path,
      mode: view.getUint32(offset + 24),
      oid: Buffer.from(bytes.subarray(offset + 40, offset + 60)).toString(
        "hex",
      ),
    })
    offset += (nameEnd - offset + 8) & ~7
  }
  let cached: GitCachedTree | null = null
  while (offset + 8 <= extensionsEnd) {
    const signature = new TextDecoder().decode(
      bytes.subarray(offset, offset + 4),
    )
    const end = offset + 8 + view.getUint32(offset + 4)
    if (end > extensionsEnd) return null
    const required = view.getUint8(offset)
    if (required < 0x41 || required > 0x5a) return null
    if (signature === "TREE" && end > offset + 8) {
      cached = cachedTrees(bytes, offset + 8, end)
      if (cached === null) return null
    }
    offset = end
  }
  return { entries, cached }
}

function treeOrder(
  left: { readonly name: string; readonly tree: boolean },
  right: { readonly name: string; readonly tree: boolean },
) {
  return Buffer.compare(
    Buffer.from(left.tree ? `${left.name}/` : left.name),
    Buffer.from(right.tree ? `${right.name}/` : right.name),
  )
}

type BuiltTree = {
  readonly oid: string
  readonly object: Uint8Array
  readonly children: ReadonlyArray<string>
}

function builtTrees(
  entries: ReadonlyArray<GitStagedEntry>,
  cached: GitCachedTree | null,
) {
  const built = new Map<string, BuiltTree>()
  const build = (
    directory: string,
    from: number,
    to: number,
    node: GitCachedTree | undefined,
  ): string => {
    if (node?.oid !== null && node?.oid !== undefined) return node.oid
    const prefix = directory === "" ? "" : `${directory}/`
    const items = new Array<{
      readonly name: string
      readonly tree: boolean
      readonly mode: string
      readonly oid: string
    }>()
    let at = from
    while (at < to) {
      const entry = entries[at]!
      const relative = entry.path.slice(prefix.length)
      const slash = relative.indexOf("/")
      if (slash === -1) {
        items.push({
          name: relative,
          tree: false,
          mode: entry.mode.toString(8),
          oid: entry.oid,
        })
        at += 1
        continue
      }
      const name = relative.slice(0, slash)
      const inside = `${prefix}${name}/`
      let next = at
      while (next < to && entries[next]!.path.startsWith(inside)) next += 1
      items.push({
        name,
        tree: true,
        mode: TREE_MODE,
        oid: build(`${prefix}${name}`, at, next, node?.children.get(name)),
      })
      at = next
    }
    items.sort(treeOrder)
    const body = Buffer.concat(
      items.flatMap((item) => [
        Buffer.from(`${item.mode} ${item.name}\0`),
        Buffer.from(item.oid, "hex"),
      ]),
    )
    const object = Buffer.concat([Buffer.from(`tree ${body.length}\0`), body])
    const oid = new CryptoHasher("sha1").update(object).digest("hex")
    built.set(directory, {
      oid,
      object,
      children: items.map((item) => `${prefix}${item.name}`),
    })
    return oid
  }
  const root = build("", 0, entries.length, cached ?? undefined)
  return { root, built }
}

function cachedAt(root: GitCachedTree, directory: string) {
  if (directory === "") return root
  let node: GitCachedTree | undefined = root
  for (const name of directory.split("/")) node = node?.children.get(name)
  return node
}

const LOOSE_COMMIT_MOST_BYTES = 1024 * 1024

export function readLooseCommitTree(objects: string, commit: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const stored = yield* fileSystem.readFile(looseObjectPath(objects, commit))
    const text = new TextDecoder().decode(
      yield* Effect.try(() =>
        inflateWithin(stored, { maxOutputLength: LOOSE_COMMIT_MOST_BYTES }),
      ),
    )
    const header = text.indexOf("\0")
    const tree = /^tree ([0-9a-f]{40})\n/u.exec(text.slice(header + 1))
    return text.startsWith("commit ") && tree !== null
      ? Option.some(tree[1]!)
      : Option.none<string>()
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
}

export type GitStagedTreeDiff = {
  readonly tree: string
  readonly paths: ReadonlyArray<string>
  readonly before: ReadonlyMap<string, string | null>
  readonly added: ReadonlyArray<string>
  readonly objects: ReadonlyArray<string>
  readonly listings: ReadonlyMap<string, ReadonlyArray<string>>
}

const TREE_OBJECT_WRITES_AT_ONCE = 16

export function stagedTreeDiff(input: {
  readonly objects: string
  readonly base: string
  readonly before: Uint8Array
  readonly after: Uint8Array
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const before = readGitIndexTree(input.before)
    const after = readGitIndexTree(input.after)
    const baseRoot = before?.cached
    if (
      before === null ||
      after === null ||
      baseRoot === null ||
      baseRoot === undefined ||
      baseRoot.oid === null
    )
      return Option.none<GitStagedTreeDiff>()
    const baseTree = yield* readLooseCommitTree(input.objects, input.base)
    if (!Option.contains(baseTree, baseRoot.oid))
      return Option.none<GitStagedTreeDiff>()
    const { root, built } = builtTrees(after.entries, after.cached)
    const objects = new Array<string>()
    const added = new Array<string>()
    const changedTrees = new Array<BuiltTree>()
    for (const [directory, tree] of built) {
      const was = cachedAt(baseRoot, directory)
      if (was !== undefined && was.oid === null)
        return Option.none<GitStagedTreeDiff>()
      if (was?.oid === tree.oid) continue
      changedTrees.push(tree)
      if (directory === "") continue
      objects.push(tree.oid)
      if (was === undefined) added.push(directory)
    }
    yield* Effect.forEach(
      changedTrees,
      (tree) => {
        const file = looseObjectPath(input.objects, tree.oid)
        return fileSystem
          .exists(file)
          .pipe(
            Effect.flatMap((present) =>
              present
                ? Effect.void
                : placeLooseObject(file, zlibStream(tree.object)),
            ),
          )
      },
      { concurrency: TREE_OBJECT_WRITES_AT_ONCE, discard: true },
    )
    const kept = new Map(before.entries.map((entry) => [entry.path, entry]))
    const paths = new Array<string>()
    const beforeOids = new Map<string, string | null>()
    for (const entry of after.entries) {
      const was = kept.get(entry.path)
      kept.delete(entry.path)
      if (was !== undefined && was.oid === entry.oid && was.mode === entry.mode)
        continue
      paths.push(entry.path)
      beforeOids.set(entry.path, was?.oid ?? null)
      if (was === undefined) added.push(entry.path)
      if (entry.mode !== GITLINK_MODE) objects.push(entry.oid)
    }
    for (const [path, was] of kept) {
      paths.push(path)
      beforeOids.set(path, was.oid)
    }
    return Option.some<GitStagedTreeDiff>({
      tree: root,
      paths,
      before: beforeOids,
      added,
      objects,
      listings: new Map(
        [...built].map(([directory, tree]) => [directory, tree.children]),
      ),
    })
  }).pipe(Effect.orElseSucceed(() => Option.none<GitStagedTreeDiff>()))
}

const VERSION_DIRECTORY = /^[0-9a-f]{40,64}$/u
const CHECKOUT_PATHS_AT_ONCE = 512

const SEALED_FOLDER_MODE = 0o555
const OPEN_FOLDER_MODE = 0o755
const SEALED_FILE_BITS = 0o555
const MODES_CHANGED_AT_ONCE = 32
const COLLECTED_VERSION = /^\.collected-/u

function versionsOnDisk(versions: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<{ readonly commit: string; readonly at: number }> = []
    for (const name of yield* fileSystem.readDirectory(versions)) {
      if (!VERSION_DIRECTORY.test(name)) continue
      const info = yield* fileSystem
        .stat(path.join(versions, name))
        .pipe(Effect.option)
      if (Option.isNone(info)) continue
      found.push({
        commit: name,
        at: Option.match(info.value.mtime, {
          onNone: () => 0,
          onSome: (time) => time.getTime(),
        }),
      })
    }
    return found
  })
}

function newestOf(
  found: ReadonlyArray<{ readonly commit: string; readonly at: number }>,
) {
  let newest: { readonly commit: string; readonly at: number } | null = null
  for (const version of found)
    if (newest === null || version.at > newest.at) newest = version
  return newest?.commit ?? null
}

function newestVersionOnDisk(versions: string) {
  return versionsOnDisk(versions).pipe(Effect.map(newestOf))
}

function listedFolder(folder: string) {
  return Effect.tryPromise({
    try: () => readdir(folder, { withFileTypes: true }),
    catch: (cause) =>
      cause instanceof Error ? cause : new Error(String(cause)),
  })
}

function foldersAndFilesOf(root: string) {
  return Effect.gen(function* () {
    const folders: Array<string> = [root]
    const files: Array<string> = []
    let waiting = [root]
    while (waiting.length > 0) {
      const below: Array<string> = []
      for (const folder of waiting)
        for (const entry of yield* listedFolder(folder)) {
          const at = `${folder}/${entry.name}`
          if (entry.isDirectory()) below.push(at)
          else if (entry.isFile()) files.push(at)
        }
      folders.push(...below)
      waiting = below
    }
    return { folders, files }
  })
}

function sealFile(file: string) {
  return FileSystem.FileSystem.use((fileSystem) =>
    fileSystem
      .stat(file)
      .pipe(
        Effect.flatMap((info) =>
          info.type === "File"
            ? fileSystem.chmod(file, info.mode & SEALED_FILE_BITS)
            : Effect.void,
        ),
      ),
  )
}

function changeFolderModes(folders: ReadonlyArray<string>, mode: number) {
  return FileSystem.FileSystem.use((fileSystem) =>
    Effect.forEach(
      folders,
      (folder) =>
        fileSystem
          .chmod(folder, mode)
          .pipe(
            Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
          ),
      { concurrency: MODES_CHANGED_AT_ONCE, discard: true },
    ),
  )
}

function sealWholeTree(root: string) {
  return Effect.gen(function* () {
    const { folders, files } = yield* foldersAndFilesOf(root)
    yield* Effect.forEach(files, sealFile, {
      concurrency: MODES_CHANGED_AT_ONCE,
      discard: true,
    })
    yield* changeFolderModes(folders, SEALED_FOLDER_MODE)
  })
}

function foldersHoldingChanges(root: string, relatives: ReadonlyArray<string>) {
  return Path.Path.use((path) => {
    const folders = new Set<string>([root])
    for (const relative of relatives) {
      let parent = path.dirname(relative)
      while (parent !== ".") {
        folders.add(path.join(root, parent))
        parent = path.dirname(parent)
      }
    }
    return Effect.succeed([...folders])
  })
}

export function versionSealed(version: string) {
  return FileSystem.FileSystem.use((fileSystem) =>
    fileSystem.stat(version),
  ).pipe(
    Effect.map((info) => (info.mode & 0o222) === 0),
    Effect.orElseSucceed(() => false),
  )
}

export function removeVersionTree(tree: string) {
  return FileSystem.FileSystem.use((fileSystem) =>
    fileSystem.remove(tree, { recursive: true, force: true }).pipe(
      Effect.catch(() =>
        foldersAndFilesOf(tree).pipe(
          Effect.flatMap(({ folders }) =>
            changeFolderModes(folders, OPEN_FOLDER_MODE),
          ),
          Effect.andThen(
            fileSystem.remove(tree, { recursive: true, force: true }),
          ),
        ),
      ),
    ),
  )
}

export function releaseVersionsOnDisk(input: {
  readonly versions: string
  readonly held: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fileSystem.exists(input.versions)))
      return { removed: 0, held: 0 }
    const found = yield* versionsOnDisk(input.versions)
    const newest = newestOf(found)
    const held = new Set(input.held.map((view) => path.resolve(view)))
    let removed = 0
    let kept = 0
    for (const { commit } of found) {
      if (commit === newest) continue
      const view = path.join(input.versions, commit)
      if (held.has(path.resolve(view))) {
        kept += 1
        continue
      }
      const aside = path.join(
        input.versions,
        `.collected-${crypto.randomUUID()}`,
      )
      const moved = yield* fileSystem.rename(view, aside).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (!moved) continue
      yield* fileSystem.remove(versionIndexOnDisk(view), { force: true })
      yield* removeVersionTree(aside)
      removed += 1
    }
    const present = new Set(found.map((version) => version.commit))
    for (const name of yield* fileSystem.readDirectory(input.versions)) {
      const indexed = name.endsWith(".index") ? name.slice(0, -6) : ""
      if (COLLECTED_VERSION.test(name))
        yield* removeVersionTree(path.join(input.versions, name))
      else if (
        VERSION_DIRECTORY.test(indexed) &&
        !present.has(indexed) &&
        !(yield* fileSystem.exists(path.join(input.versions, indexed)))
      )
        yield* fileSystem.remove(path.join(input.versions, name), {
          force: true,
        })
    }
    return { removed, held: kept }
  })
}

function changedBetween(listing: string) {
  const fields = listing.split("\0")
  const removed: Array<string> = []
  const written: Array<string> = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]?.split(" ").at(-1)
    const changed = fields[index + 1]
    if (changed === undefined) continue
    if (status === "D") removed.push(changed)
    else {
      if (status === "T") removed.push(changed)
      written.push(changed)
    }
  }
  return { removed, written }
}

function removeWithEmptyParents(root: string, relative: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fileSystem.remove(path.join(root, relative), { force: true })
    let parent = path.dirname(relative)
    while (parent !== ".") {
      const absolute = path.join(root, parent)
      if ((yield* fileSystem.readDirectory(absolute)).length > 0) return
      yield* fileSystem.remove(absolute, { recursive: true })
      parent = path.dirname(parent)
    }
  }).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))
}

const VERSION_INDEX_SETTINGS = [
  "index.version=2",
  "index.skipHash=false",
  "core.splitIndex=false",
  "core.untrackedCache=false",
  "core.fsmonitor=false",
  "core.checkStat=minimal",
  "core.trustctime=false",
].flatMap((setting) => ["-c", setting])

export function versionIndexOnDisk(version: string) {
  return `${version}.index`
}

export function commitFilesOnDisk<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
  readonly commit: string
  readonly versions: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = path.join(input.versions, input.commit)
    if (yield* fileSystem.exists(target)) return target
    yield* fileSystem.makeDirectory(input.versions, { recursive: true })
    const previous = yield* newestVersionOnDisk(input.versions)
    const sealed = !(yield* volumeCanClone(input.versions))
    const staging = yield* fileSystem.makeTempDirectory({
      directory: input.versions,
      prefix: `.${input.commit}.`,
    })
    const index = `${staging}.index`
    const env = { GIT_INDEX_FILE: index }
    const seeded =
      previous !== null &&
      (yield* fileSystem
        .copyFile(
          versionIndexOnDisk(path.join(input.versions, previous)),
          index,
        )
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ))
    yield* input.git({
      env,
      args: [
        ...VERSION_INDEX_SETTINGS,
        "--git-dir",
        input.gitDir,
        "read-tree",
        ...(seeded ? ["-m", "-i"] : []),
        input.commit,
      ],
    })
    const checkout = (paths: ReadonlyArray<string>) =>
      input.git({
        env,
        args: [
          ...VERSION_INDEX_SETTINGS,
          "--git-dir",
          input.gitDir,
          "--work-tree",
          staging,
          "checkout-index",
          "--force",
          "--index",
          ...(paths.length === 0 ? ["--all"] : ["--", ...paths]),
        ],
      })
    const linksPrevious =
      sealed &&
      previous !== null &&
      (yield* versionSealed(path.join(input.versions, previous)))
    if (previous === null) yield* checkout([])
    else {
      const changes = changedBetween(
        yield* input.git({
          args: [
            "--git-dir",
            input.gitDir,
            "diff-tree",
            "-r",
            "-z",
            "--no-renames",
            previous,
            input.commit,
          ],
        }),
      )
      yield* fileSystem.remove(staging, { recursive: true })
      yield* cloneTree(
        path.join(input.versions, previous),
        staging,
        [],
        [],
        linksPrevious ? "link" : "copy",
      )
      const changedFolders = yield* foldersHoldingChanges(staging, [
        ...changes.removed,
        ...changes.written,
      ])
      if (sealed) yield* changeFolderModes(changedFolders, OPEN_FOLDER_MODE)
      for (const removed of changes.removed)
        yield* removeWithEmptyParents(staging, removed)
      if (sealed)
        yield* Effect.forEach(
          changes.written,
          (written) =>
            fileSystem.remove(path.join(staging, written), { force: true }),
          { concurrency: MODES_CHANGED_AT_ONCE, discard: true },
        )
      for (
        let at = 0;
        at < changes.written.length;
        at += CHECKOUT_PATHS_AT_ONCE
      )
        yield* checkout(changes.written.slice(at, at + CHECKOUT_PATHS_AT_ONCE))
      if (!seeded)
        yield* input.git({
          env,
          args: [
            ...VERSION_INDEX_SETTINGS,
            "--git-dir",
            input.gitDir,
            "--work-tree",
            staging,
            "update-index",
            "-q",
            "--refresh",
          ],
        })
      if (linksPrevious) {
        yield* Effect.forEach(
          changes.written,
          (written) =>
            fileSystem.readLink(path.join(staging, written)).pipe(
              Effect.option,
              Effect.flatMap((link) =>
                Option.isSome(link)
                  ? Effect.void
                  : sealFile(path.join(staging, written)),
              ),
            ),
          { concurrency: MODES_CHANGED_AT_ONCE, discard: true },
        )
        yield* changeFolderModes(changedFolders, SEALED_FOLDER_MODE)
      }
    }
    if (sealed && !linksPrevious) yield* sealWholeTree(staging)
    const now = new Date()
    yield* fileSystem.utimes(staging, now, now)
    const placed = yield* fileSystem.rename(staging, target).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        fileSystem
          .exists(target)
          .pipe(
            Effect.flatMap((present) =>
              present
                ? removeVersionTree(staging).pipe(Effect.as(false))
                : Effect.fail(cause),
            ),
          ),
      ),
    )
    if (placed)
      yield* fileSystem
        .rename(index, versionIndexOnDisk(target))
        .pipe(Effect.ignore)
    yield* fileSystem.remove(index, { force: true })
    return target
  })
}

function gitObjectStores(common: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const pending = [yield* fs.realPath(path.join(common, "objects"))]
    const stores = new Map<string, ReadonlyArray<string>>()
    for (let index = 0; index < pending.length; index += 1) {
      const directory = pending[index]!
      if (stores.has(directory)) continue
      if (stores.size >= 32)
        return yield* Effect.fail(
          new Error(
            "Repository object stores exceed the read-directory bound.",
          ),
        )
      const file = path.join(directory, "info", "alternates")
      const alternates = (yield* fs.exists(file))
        ? yield* Effect.forEach(
            (yield* fs.readFileString(file))
              .split("\n")
              .filter((entry) => entry.length > 0),
            (entry) => fs.realPath(path.resolve(directory, entry)),
          )
        : []
      stores.set(directory, alternates)
      pending.push(...alternates)
    }
    return stores
  })
}

type GitFed<E, R> = (input: {
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: Uint8Array
  readonly untimed?: boolean
}) => Effect.Effect<string, E, R>

function entriesOnDisk<E, R>(input: {
  readonly git: GitFed<E, R>
  readonly gitDir: string
  readonly scratch: string
  readonly commit: string
  readonly paths: ReadonlyArray<string>
  readonly target: string
}) {
  return Effect.gen(function* () {
    if (input.paths.length === 0) return
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({
        directory: input.scratch,
        prefix: "line-index-",
      }),
      (held) =>
        Effect.gen(function* () {
          const env = { GIT_INDEX_FILE: path.join(held, "index") }
          yield* input.git({
            env,
            args: [
              ...VERSION_INDEX_SETTINGS,
              "--no-replace-objects",
              "--git-dir",
              input.gitDir,
              "read-tree",
              input.commit,
            ],
          })
          yield* input.git({
            env,
            untimed: true,
            stdin: new TextEncoder().encode(
              input.paths.map((entry) => `${entry}\0`).join(""),
            ),
            args: [
              ...VERSION_INDEX_SETTINGS,
              "--no-replace-objects",
              "--git-dir",
              input.gitDir,
              "--work-tree",
              input.target,
              "checkout-index",
              "--force",
              "-z",
              "--stdin",
            ],
          })
        }),
      (held) =>
        fileSystem.remove(held, { recursive: true }).pipe(Effect.ignore),
    )
  })
}

export function lineChangesOnDisk<E, R>(input: {
  readonly git: GitFed<E, R>
  readonly gitDir: string
  readonly scratch: string
  readonly fork: string
  readonly tip: string
  readonly forkTree: string
  readonly tipTree: string
}) {
  return Effect.gen(function* () {
    const fields = (yield* input.git({
      untimed: true,
      args: [
        "--no-replace-objects",
        "--git-dir",
        input.gitDir,
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--raw",
        "--no-abbrev",
        input.fork,
        input.tip,
      ],
    }))
      .split("\0")
      .filter((field) => field.length > 0)
    const atFork: Array<string> = []
    const atTip: Array<string> = []
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [forkMode = "", tipMode = ""] = fields[index]!.split(" ")
      const changed = fields[index + 1]!
      if (forkMode !== ":000000" && forkMode !== ":160000") atFork.push(changed)
      if (tipMode !== "000000" && tipMode !== "160000") atTip.push(changed)
    }
    yield* entriesOnDisk({
      git: input.git,
      gitDir: input.gitDir,
      scratch: input.scratch,
      commit: input.fork,
      paths: atFork,
      target: input.forkTree,
    })
    yield* entriesOnDisk({
      git: input.git,
      gitDir: input.gitDir,
      scratch: input.scratch,
      commit: input.tip,
      paths: atTip,
      target: input.tipTree,
    })
  })
}

export function gitReadDirectories<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const common = yield* input.git({
      args: [
        "--git-dir",
        input.gitDir,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ],
    })
    const directories = new Set([
      yield* fs.realPath(common),
      yield* fs.realPath(input.gitDir),
    ])
    for (const directory of (yield* gitObjectStores(common)).keys())
      directories.add(directory)
    return [...directories].filter(
      (directory) =>
        ![...directories].some(
          (other) => other !== directory && directory.startsWith(`${other}/`),
        ),
    )
  })
}

const MOST_LOOSE_REFS_TO_CLONE = 2048

type GitConfigEntry = {
  readonly section: string
  readonly subsection: string | undefined
  readonly key: string
  readonly value: string
}

export function gitConfigEntries(text: string) {
  const entries: Array<GitConfigEntry> = []
  let section = ""
  let subsection: string | undefined
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue
    const header = /^\[([^\s\]"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]$/u.exec(line)
    if (header !== null) {
      section = header[1]!.toLowerCase()
      subsection = header[2]?.replace(/\\(.)/gu, "$1")
      continue
    }
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/u.exec(line)
    if (pair === null) continue
    const value = (pair[2] ?? "true").trim()
    entries.push({
      section,
      subsection,
      key: pair[1]!.toLowerCase(),
      value:
        value.startsWith('"') && value.endsWith('"') && value.length >= 2
          ? value.slice(1, -1).replace(/\\(.)/gu, "$1")
          : value,
    })
  }
  return entries
}

function isFolderRemote(url: string) {
  return (
    url.startsWith("/") ||
    url.startsWith(".") ||
    url.startsWith("file:") ||
    url.startsWith("~")
  )
}

function quotedGitValue(value: string) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

function remoteSections(
  entries: ReadonlyArray<GitConfigEntry>,
  hostedOnly: boolean,
) {
  const remotes = new Map<string, Array<GitConfigEntry>>()
  for (const entry of entries) {
    if (
      entry.section !== "remote" ||
      entry.subsection === undefined ||
      (entry.key !== "url" && entry.key !== "pushurl")
    )
      continue
    remotes.set(entry.subsection, [
      ...(remotes.get(entry.subsection) ?? []),
      entry,
    ])
  }
  return [...remotes]
    .filter(
      ([, values]) =>
        !hostedOnly || !values.some((entry) => isFolderRemote(entry.value)),
    )
    .map(
      ([name, values]) =>
        `[remote ${quotedGitValue(name)}]\n${values
          .map((entry) => `\t${entry.key} = ${quotedGitValue(entry.value)}\n`)
          .join(
            "",
          )}\tfetch = ${quotedGitValue(`+refs/heads/*:refs/remotes/${name}/*`)}\n`,
    )
    .join("")
}

function userSection(entries: ReadonlyArray<GitConfigEntry>) {
  const user = entries.filter(
    (entry) => entry.section === "user" && entry.subsection === undefined,
  )
  return user.length === 0
    ? ""
    : `[user]\n${user.map((entry) => `\t${entry.key} = ${quotedGitValue(entry.value)}\n`).join("")}`
}

function looseRefCount(directory: string, limit: number) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const pending = [directory]
    let count = 0
    while (pending.length > 0 && count <= limit) {
      const here = pending.pop()!
      for (const name of yield* fileSystem.readDirectory(here)) {
        count += 1
        const entry = path.join(here, name)
        if ((yield* fileSystem.stat(entry)).type === "Directory")
          pending.push(entry)
      }
    }
    return count
  })
}

function repositoryClonesAsFiles(
  common: string,
  entries: ReadonlyArray<GitConfigEntry>,
) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const plainFormat = entries.every(
      (entry) =>
        entry.section !== "extensions" || entry.key === "worktreeconfig",
    )
    if (
      !plainFormat ||
      (yield* fileSystem.exists(path.join(common, "shallow"))) ||
      (yield* fileSystem.exists(path.join(common, "reftable")))
    )
      return false
    return (
      (yield* looseRefCount(
        path.join(common, "refs"),
        MOST_LOOSE_REFS_TO_CLONE,
      )) <= MOST_LOOSE_REFS_TO_CLONE
    )
  })
}

export function exportGitFolder<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
  readonly commit: string
  readonly folderPath: string
  readonly leftOut: ReadonlyArray<string>
  readonly staged: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const env = { GIT_INDEX_FILE: `${input.staged}.index` }
    const nestedLeftOut = input.leftOut
      .filter((nested) => nested.startsWith(`${input.folderPath}/`))
      .map((nested) => nested.slice(input.folderPath.length + 1))
    yield* fileSystem.makeDirectory(input.staged)
    yield* input.git({
      args: [
        "--git-dir",
        input.gitDir,
        "read-tree",
        `${input.commit}:${input.folderPath}`,
      ],
      env,
    })
    if (nestedLeftOut.length > 0)
      yield* input.git({
        args: [
          "--literal-pathspecs",
          "--git-dir",
          input.gitDir,
          "--work-tree",
          input.staged,
          "rm",
          "--cached",
          "-r",
          "-f",
          "-q",
          "--ignore-unmatch",
          "--",
          ...nestedLeftOut,
        ],
        env,
      })
    yield* input.git({
      args: [
        "--git-dir",
        input.gitDir,
        "--work-tree",
        input.staged,
        "checkout-index",
        "--all",
        "--force",
      ],
      env,
    })
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem
        yield* fileSystem
          .remove(`${input.staged}.index`, { force: true })
          .pipe(Effect.ignore)
      }),
    ),
  )
}

export function privateGitRepository<E, R>(input: {
  readonly git: GitText<E, R>
  readonly source: string
  readonly gitDir: string
  readonly hostedRemotesOnly?: boolean
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const common = yield* input.git({
      args: [
        "--git-dir",
        input.source,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ],
    })
    const configured = gitConfigEntries(
      yield* fileSystem
        .readFileString(path.join(common, "config"))
        .pipe(Effect.orElseSucceed(() => "")),
    )
    const clonesAsFiles = yield* repositoryClonesAsFiles(common, configured)
    if (clonesAsFiles) {
      yield* fileSystem.makeDirectory(input.gitDir, { recursive: true })
      const packed = path.join(common, "packed-refs")
      yield* cloneFiles([
        {
          from: path.join(common, "refs"),
          to: path.join(input.gitDir, "refs"),
        },
        {
          from: path.join(common, "HEAD"),
          to: path.join(input.gitDir, "HEAD"),
        },
        ...((yield* fileSystem.exists(packed))
          ? [{ from: packed, to: path.join(input.gitDir, "packed-refs") }]
          : []),
      ])
      const coreValue = (key: string, fallback: string) =>
        configured
          .filter((entry) => entry.section === "core" && entry.key === key)
          .at(-1)?.value ?? fallback
      yield* fileSystem.writeFileString(
        path.join(input.gitDir, "config"),
        [
          "[core]",
          "\trepositoryformatversion = 0",
          `\tfilemode = ${coreValue("filemode", "true")}`,
          "\tbare = true",
          `\tignorecase = ${coreValue("ignorecase", "false")}`,
          `\tprecomposeunicode = ${coreValue("precomposeunicode", "false")}`,
          "",
        ].join("\n"),
      )
    } else {
      yield* input.git({
        args: [
          "clone",
          "--quiet",
          "--mirror",
          "--shared",
          common,
          input.gitDir,
        ],
      })
      yield* fileSystem.remove(path.join(input.gitDir, "objects"), {
        recursive: true,
        force: true,
      })
    }
    const stores = yield* gitObjectStores(common)
    const privateStores = new Map(
      [...stores.keys()].map((source, index) => [
        source,
        index === 0
          ? path.join(input.gitDir, "objects")
          : path.join(input.gitDir, "outer-object-stores", String(index)),
      ]),
    )
    for (const [source, alternates] of stores) {
      const destination = privateStores.get(source)!
      yield* fileSystem.makeDirectory(path.dirname(destination), {
        recursive: true,
      })
      yield* cloneTree(source, destination)
      const file = path.join(destination, "info", "alternates")
      if (alternates.length === 0) {
        yield* fileSystem.remove(file, { force: true })
      } else {
        yield* fileSystem.writeFileString(
          file,
          `${alternates.map((alternate) => path.relative(destination, privateStores.get(alternate)!)).join("\n")}\n`,
        )
      }
    }
    const excluded = path.join(common, "info", "exclude")
    if (yield* fileSystem.exists(excluded)) {
      yield* fileSystem.makeDirectory(path.join(input.gitDir, "info"), {
        recursive: true,
      })
      yield* fileSystem.copyFile(
        excluded,
        path.join(input.gitDir, "info", "exclude"),
      )
    }
    if (!clonesAsFiles)
      yield* input.git({
        args: [
          "--git-dir",
          input.gitDir,
          "config",
          "--remove-section",
          "remote.origin",
        ],
      })
    yield* fileSystem.writeFileString(
      path.join(input.gitDir, "config"),
      `[core]\n\thooksPath = /dev/null\n${userSection(configured)}${remoteSections(configured, input.hostedRemotesOnly ?? false)}`,
      { flag: "a" },
    )
    return input.gitDir
  })
}

export function treeWithout<E, R>(input: {
  readonly git: GitText<E, R>
  readonly gitDir: string
  readonly commit: string
  readonly scratch: string
  readonly leaveOut: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const env = { GIT_INDEX_FILE: path.join(input.scratch, "sealed-index") }
    yield* input.git({
      env,
      args: ["--git-dir", input.gitDir, "read-tree", input.commit],
    })
    if (input.leaveOut.length > 0)
      yield* input.git({
        env,
        args: [
          "--git-dir",
          input.gitDir,
          "rm",
          "-r",
          "--cached",
          "--quiet",
          "--ignore-unmatch",
          "--",
          ...input.leaveOut,
        ],
      })
    return yield* input.git({
      env,
      args: ["--git-dir", input.gitDir, "write-tree"],
    })
  })
}

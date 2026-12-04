import {
  type GitIdentity,
  type GitText,
  looseObjectPath,
  placeLooseObject,
  zlibStream,
} from "@outer/plugin-helpers/git-commit-on-disk"
import { commitFilesRefused } from "@outer/services/folder-kind/commit-files"
import {
  foldingFolderPaths,
  folderTreeFoldingMessage,
} from "@outer/services/sandbox"
import { CryptoHasher } from "bun"
import { Effect, FileSystem } from "effect"

const TREE_MODE = "40000"
const LINK_MODE = "120000"
const SUBMODULE_MODE = "160000"
const EXECUTABLE_MODE = "100755"
const PLAIN_MODE = "100644"
const ATTRIBUTES_FILE = ".gitattributes"

type GitBytes<E, R> = (input: {
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin: Uint8Array
}) => Effect.Effect<Uint8Array, E, R>

type TreeEntry = { readonly mode: string; readonly oid: string }
type TreeListing = ReadonlyMap<string, TreeEntry>

type Edit = {
  readonly children: Map<string, Edit>
  written: TreeEntry | null
  removed: boolean
}

type WrittenFile = { readonly path: string; readonly executable: boolean }
type WrittenBlob = WrittenFile & { readonly oid: string }

type CommitPlace<E, R> = {
  readonly git: GitText<E, R>
  readonly gitBytes: GitBytes<E, R>
  readonly gitDir: string
}

function parentOf(path: string) {
  return path.split("/").slice(0, -1).join("/")
}

function inside(directory: string, name: string) {
  return directory === "" ? name : `${directory}/${name}`
}

function storedName(name: string) {
  return Buffer.from(name, "utf8").toString("latin1")
}

function shownName(name: string) {
  return Buffer.from(name, "latin1").toString("utf8")
}

function directoriesAbove(paths: ReadonlyArray<string>) {
  const directories = new Set([""])
  for (const path of paths)
    for (
      let directory = parentOf(path);
      directory !== "";
      directory = parentOf(directory)
    )
      directories.add(directory)
  return [...directories]
}

function treeEntries(bytes: Buffer, oidBytes: number): TreeListing {
  const entries = new Map<string, TreeEntry>()
  let at = 0
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at)
    const end = bytes.indexOf(0, space)
    entries.set(bytes.toString("latin1", space + 1, end), {
      mode: bytes.toString("latin1", at, space),
      oid: bytes.toString("hex", end + 1, end + 1 + oidBytes),
    })
    at = end + 1 + oidBytes
  }
  return entries
}

function readTrees<E, R>(
  place: CommitPlace<E, R>,
  commit: string,
  directories: ReadonlyArray<string>,
) {
  return Effect.gen(function* () {
    const asked = directories.map((directory) =>
      directory === "" ? `${commit}^{tree}` : `${commit}:${directory}`,
    )
    const answered = Buffer.from(
      yield* place.gitBytes({
        args: [
          "--no-replace-objects",
          "--git-dir",
          place.gitDir,
          "cat-file",
          "--batch",
          "-z",
        ],
        stdin: Buffer.from(asked.map((spec) => `${spec}\0`).join("")),
      }),
    )
    const listings = new Map<string, TreeListing>()
    let rootTree = ""
    let at = 0
    for (const [index, spec] of asked.entries()) {
      const missing = Buffer.from(`${spec} missing\n`)
      if (answered.subarray(at, at + missing.length).equals(missing)) {
        at += missing.length
        continue
      }
      const line = answered.indexOf(0x0a, at)
      const [oid = "", type = "", size = ""] = answered
        .toString("latin1", at, line)
        .split(" ")
      const start = line + 1
      const end = start + Number(size)
      const directory = directories[index]!
      if (directory === "") rootTree = oid
      if (type === "tree")
        listings.set(
          directory,
          treeEntries(answered.subarray(start, end), oid.length / 2),
        )
      at = end + 1
    }
    return { rootTree, listings }
  })
}

function editsOf(
  written: ReadonlyArray<WrittenBlob>,
  removed: ReadonlyArray<string>,
) {
  const root: Edit = { children: new Map(), written: null, removed: false }
  const editAt = (path: string) => {
    let edit = root
    for (const segment of path.split("/")) {
      const name = storedName(segment)
      const next = edit.children.get(name) ?? {
        children: new Map(),
        written: null,
        removed: false,
      }
      edit.children.set(name, next)
      edit = next
    }
    return edit
  }
  for (const path of removed) editAt(path).removed = true
  for (const file of written)
    editAt(file.path).written = {
      mode: file.executable ? EXECUTABLE_MODE : PLAIN_MODE,
      oid: file.oid,
    }
  return root
}

function holdsWritten(edit: Edit): boolean {
  return edit.written !== null || [...edit.children.values()].some(holdsWritten)
}

function writeTree(gitDir: string, entries: TreeListing, oidLength: number) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const ordered = [...entries]
      .map(([name, entry]) => ({
        name,
        entry,
        order: entry.mode === TREE_MODE ? `${name}/` : name,
      }))
      .sort((left, right) =>
        left.order < right.order ? -1 : left.order > right.order ? 1 : 0,
      )
    const body = Buffer.concat(
      ordered.flatMap(({ name, entry }) => [
        Buffer.from(`${entry.mode} ${name}\0`, "latin1"),
        Buffer.from(entry.oid, "hex"),
      ]),
    )
    const object = Buffer.concat([Buffer.from(`tree ${body.length}\0`), body])
    const oid = new CryptoHasher(oidLength === 64 ? "sha256" : "sha1")
      .update(object)
      .digest("hex")
    const file = looseObjectPath(`${gitDir}/objects`, oid)
    if (!(yield* fileSystem.exists(file)))
      yield* placeLooseObject(file, zlibStream(object))
    return oid
  })
}

function refuseFolding(
  directory: string,
  before: TreeListing,
  entries: TreeListing,
) {
  const names = new Map(
    [...entries.keys()].map((name) => [shownName(name), name] as const),
  )
  const folding = foldingFolderPaths(
    names.keys(),
    (shown) => !before.has(names.get(shown) ?? shown),
  )
  return folding.length === 0
    ? Effect.void
    : Effect.fail(
        commitFilesRefused(
          folderTreeFoldingMessage(
            folding.map((name) => inside(directory, name)),
          ),
        ),
      )
}

function editedTree<E, R>(
  place: CommitPlace<E, R>,
  input: {
    readonly base: string
    readonly written: ReadonlyArray<WrittenBlob>
    readonly removed: ReadonlyArray<string>
  },
) {
  return Effect.gen(function* () {
    const { listings, rootTree } = yield* readTrees(
      place,
      input.base,
      directoriesAbove([
        ...input.written.map((file) => file.path),
        ...input.removed,
      ]),
    )
    if (rootTree === "")
      return yield* commitFilesRefused(
        "This computer does not hold the version the files are committed over.",
      )
    const absent: TreeListing = new Map()
    const apply = (
      directory: string,
      edit: Edit,
      before: TreeListing,
    ): Effect.Effect<
      TreeListing,
      | ReturnType<typeof commitFilesRefused>
      | Effect.Error<ReturnType<typeof writeTree>>,
      Effect.Services<ReturnType<typeof writeTree>>
    > =>
      Effect.gen(function* () {
        const entries = new Map(before)
        for (const [name, change] of edit.children) {
          const path = inside(directory, shownName(name))
          const held = change.removed ? undefined : entries.get(name)
          if (change.removed) entries.delete(name)
          if (change.written !== null) {
            entries.set(name, change.written)
            continue
          }
          if (change.children.size === 0) continue
          if (held?.mode === LINK_MODE || held?.mode === SUBMODULE_MODE)
            return yield* commitFilesRefused(
              `${path} is a ${held.mode === LINK_MODE ? "symbolic link" : "submodule"} in this Folder, so nothing is committed below it.`,
            )
          const tree = held?.mode === TREE_MODE ? held : undefined
          if (tree === undefined && !holdsWritten(change)) continue
          const below = yield* apply(
            path,
            change,
            tree === undefined ? absent : (listings.get(path) ?? absent),
          )
          if (below.size === 0) entries.delete(name)
          else
            entries.set(name, {
              mode: TREE_MODE,
              oid: yield* writeTree(place.gitDir, below, rootTree.length),
            })
        }
        yield* refuseFolding(directory, before, entries)
        return entries
      })
    const entries = yield* apply(
      "",
      editsOf(input.written, input.removed),
      listings.get("") ?? absent,
    )
    return {
      baseTree: rootTree,
      tree: yield* writeTree(place.gitDir, entries, rootTree.length),
    }
  })
}

function listedPath(path: string) {
  return path.startsWith('"') || path.includes("\n")
    ? `"${path.replace(/[\\"]/gu, "\\$&").replaceAll("\n", "\\n")}"`
    : path
}

function writtenBlobs<E, R>(
  place: CommitPlace<E, R>,
  input: {
    readonly changes: string
    readonly files: ReadonlyArray<WrittenFile>
    readonly attributesFrom: string | null
  },
) {
  return Effect.gen(function* () {
    if (input.files.length === 0) return []
    const listed = Buffer.from(
      yield* place.gitBytes({
        cwd: input.changes,
        env: { HOME: "/nonexistent" },
        args: [
          "--git-dir",
          place.gitDir,
          ...(input.attributesFrom === null
            ? []
            : ["-c", `attr.tree=${input.attributesFrom}`]),
          "hash-object",
          "-w",
          ...(input.attributesFrom === null ? ["--no-filters"] : []),
          "--stdin-paths",
        ],
        stdin: Buffer.from(
          input.files.map((file) => `${listedPath(file.path)}\n`).join(""),
        ),
      }),
    )
      .toString("utf8")
      .split("\n")
    return input.files.map(
      (file, index): WrittenBlob => ({ ...file, oid: listed[index]!.trim() }),
    )
  })
}

function isAttributesFile(path: string) {
  return path === ATTRIBUTES_FILE || path.endsWith(`/${ATTRIBUTES_FILE}`)
}

export function commitFilesBlobs<E, R>(
  place: CommitPlace<E, R>,
  input: {
    readonly base: string
    readonly changes: string
    readonly written: ReadonlyArray<WrittenFile>
    readonly removed: ReadonlyArray<string>
    readonly attributes: boolean
  },
) {
  return Effect.gen(function* () {
    const from = {
      changes: input.changes,
      attributesFrom: input.attributes ? `${input.base}^{tree}` : null,
    }
    const attributeFiles = input.written.filter((file) =>
      isAttributesFile(file.path),
    )
    if (
      !input.attributes ||
      (attributeFiles.length === 0 && !input.removed.some(isAttributesFile))
    )
      return yield* writtenBlobs(place, { ...from, files: input.written })
    const first = yield* writtenBlobs(place, { ...from, files: attributeFiles })
    const { tree } = yield* editedTree(place, {
      base: input.base,
      written: first,
      removed: input.removed,
    })
    const rest = yield* writtenBlobs(place, {
      changes: input.changes,
      files: input.written.filter((file) => !isAttributesFile(file.path)),
      attributesFrom: tree,
    })
    return [...first, ...rest]
  })
}

export function commitFilesOver<E, R>(
  place: CommitPlace<E, R>,
  input: {
    readonly base: string
    readonly parents: ReadonlyArray<string>
    readonly written: ReadonlyArray<WrittenBlob>
    readonly removed: ReadonlyArray<string>
    readonly identity: GitIdentity
    readonly title: string
  },
) {
  return Effect.gen(function* () {
    const edited = yield* editedTree(place, input)
    const commit = yield* place.git({
      env: input.identity,
      args: [
        "--git-dir",
        place.gitDir,
        "commit-tree",
        edited.tree,
        ...input.parents.flatMap((parent) => ["-p", parent]),
        "-m",
        input.title,
      ],
    })
    return { ...edited, commit }
  })
}

export function commitFilesIdentity(
  otherwise: GitIdentity,
  named: {
    readonly author?: { readonly name: string; readonly email: string }
    readonly committer?: { readonly name: string; readonly email: string }
  },
): GitIdentity {
  return {
    GIT_AUTHOR_NAME: named.author?.name ?? otherwise.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: named.author?.email ?? otherwise.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: named.committer?.name ?? otherwise.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL:
      named.committer?.email ?? otherwise.GIT_COMMITTER_EMAIL,
  }
}

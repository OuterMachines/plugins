import { ACCOUNT_COPY_DIRECTORY } from "@outer/gate/contracts/account-settings"
import {
  gitConfigEntries,
  onlyIntentsToAddDiffer,
} from "@outer/plugin-helpers/git-commit-on-disk"
import {
  readTaskCopyBytes,
  removeTaskCopyEntry,
  replaceTaskCopyFile,
  taskCopyEntry,
  type TaskCopyEntryError,
} from "@outer/services/sandbox/task-copy-entry"
import { homedir } from "node:os"
import { Data, Effect, FileSystem, Option, Path } from "effect"

export const UNLANDED_COPY_EXCLUDED = [`/${ACCOUNT_COPY_DIRECTORY}/`]

function withoutUnlandedExcludes(excluded: Uint8Array) {
  const lines = new TextDecoder().decode(excluded).split("\n")
  const kept = lines.filter((line) => !UNLANDED_COPY_EXCLUDED.includes(line))
  return kept.length === lines.length
    ? excluded
    : new TextEncoder().encode(kept.join("\n"))
}

export class TaskCopyRefused extends Data.TaggedError("TaskCopyRefused")<{
  readonly message: string
}> {}

export type TaskCopyRepository = {
  readonly root: string
  readonly gitDir: string
  readonly gitPath: string
  readonly objects: string
}

export type CopySandbox = {
  readonly localHttpPorts: ReadonlyArray<number>
  readonly readPaths?: ReadonlyArray<string>
  readonly writePaths?: ReadonlyArray<string>
}

export type PersonCopySettings = {
  readonly directory: string
  readonly jujutsuConfig: ReadonlyArray<string>
}

export type CopyLensCheck = Effect.Effect<
  void,
  TaskCopyRefused,
  FileSystem.FileSystem | Path.Path
>

export type CopyLens = {
  readonly gitDir: string
  readonly index: string
  readonly root: string
  readonly reads: ReadonlyArray<string>
  readonly person: PersonCopySettings | undefined
  readonly checked: CopyLensCheck
}

type CopyCommand = {
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly sandbox?: CopySandbox
  readonly before?: CopyLensCheck
}

type LensCall = {
  readonly workTree?: boolean
  readonly writes?: ReadonlyArray<string>
}

const PERSON_SETTINGS_DIRECTORY = "person-settings"
const PERSON_IGNORE_MOST_BYTES = 1024 * 1024

function confinedEnvironment(person: PersonCopySettings | undefined) {
  return { HOME: person?.directory ?? "/nonexistent" }
}

function quotedConfigPath(value: string) {
  return `"${value.replace(/[\\"]/gu, "\\$&")}"`
}

export function personHome() {
  return { HOME: homedir() }
}

export function personExcludesFile<E, R>(
  git: (args: ReadonlyArray<string>) => Effect.Effect<string, E, R>,
) {
  return git([
    "config",
    "--global",
    "--type=path",
    "--default=~/.config/git/ignore",
    "--get",
    "core.excludesFile",
  ]).pipe(
    Effect.map((named) =>
      named.startsWith("/") ? Option.some(named) : Option.none<string>(),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
}

export function personCopySettings(input: {
  readonly custody: string
  readonly excludesFile: Option.Option<string>
  readonly jujutsuConfig: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(input.custody, PERSON_SETTINGS_DIRECTORY)
    const ignore = path.join(directory, "ignore")
    const globalConfig = path.join(directory, ".gitconfig")
    const personIgnore = Option.getOrElse(input.excludesFile, () => "")
    const ignored =
      personIgnore === ""
        ? new Uint8Array()
        : yield* fileSystem.stat(personIgnore).pipe(
            Effect.flatMap((info) =>
              info.type === "File" && info.size <= PERSON_IGNORE_MOST_BYTES
                ? fileSystem.readFile(personIgnore)
                : Effect.succeed(new Uint8Array()),
            ),
            Effect.orElseSucceed(() => new Uint8Array()),
          )
    const configured = `[core]\n\texcludesFile = ${quotedConfigPath(ignore)}\n`
    yield* fileSystem.makeDirectory(directory, { recursive: true })
    const held = (file: string) =>
      fileSystem.readFile(file).pipe(Effect.orElseSucceed(() => null))
    const heldIgnore = yield* held(ignore)
    if (heldIgnore === null || !Buffer.from(heldIgnore).equals(ignored))
      yield* fileSystem.writeFile(ignore, ignored)
    const heldConfig = yield* held(globalConfig)
    if (
      heldConfig === null ||
      new TextDecoder().decode(heldConfig) !== configured
    )
      yield* fileSystem.writeFileString(globalConfig, configured)
    return {
      directory: yield* fileSystem.realPath(directory),
      jujutsuConfig: input.jujutsuConfig,
    } satisfies PersonCopySettings
  })
}

export const GATEWAY_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const

const COPY_LENS_FLAGS = [
  "--no-replace-objects",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.commitGraph=false",
  "-c",
  "diff.ignoreSubmodules=all",
  "-c",
  "submodule.recurse=false",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.file.allow=always",
] as const

export const JUJUTSU_COPY_CONFIG = [
  "--no-pager",
  "--config",
  'signing.behavior="drop"',
  "--config",
  'signing.backend="none"',
  "--config",
  "git.sign-on-push=false",
  "--config",
  'fsmonitor.backend="none"',
  "--config",
  "fsmonitor.watchman.register-snapshot-trigger=false",
  "--config",
  'ui.editor="false"',
  "--config",
  'ui.diff-editor=":builtin"',
  "--config",
  'ui.merge-editor=":builtin"',
  "--config",
  'ui.diff-formatter=":git"',
  "--config",
  'ui.paginate="never"',
] as const

const COPY_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const MOST_SYMBOLIC_REFS = 5

function refused(message: string) {
  return new TaskCopyRefused({ message })
}

export function gitAcceptsRefName(name: string) {
  const components = name.split("/")
  return (
    name.startsWith("refs/") &&
    name !== "@" &&
    !name.endsWith(".") &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !/[\x00-\x20\x7f~^:?*[\\]/u.test(name) &&
    components.every(
      (component) =>
        component !== "" &&
        !component.startsWith(".") &&
        !component.endsWith(".lock"),
    )
  )
}

function directoryPlacement(target: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const real = yield* fileSystem
      .realPath(target)
      .pipe(Effect.orElseSucceed(() => null))
    if (real === target) {
      const info = yield* fileSystem.stat(target).pipe(Effect.option)
      return Option.isSome(info) && info.value.type === "Directory"
        ? "held"
        : "elsewhere"
    }
    const linked = yield* fileSystem.readLink(target).pipe(Effect.option)
    const there = yield* fileSystem
      .exists(target)
      .pipe(Effect.orElseSucceed(() => true))
    return Option.isNone(linked) && !there ? "missing" : "elsewhere"
  })
}

function confirmedDirectory(
  target: string,
  said: { readonly missing: string; readonly elsewhere: string },
) {
  return directoryPlacement(target).pipe(
    Effect.flatMap((placement) =>
      placement === "held"
        ? Effect.succeed(target)
        : Effect.fail(
            refused(placement === "missing" ? said.missing : said.elsewhere),
          ),
    ),
  )
}

function jujutsuFolder(root: string, relative: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path
    return yield* confirmedDirectory(path.join(root, ...relative.split("/")), {
      missing: `The copy's ${relative} is missing, so Outer does not run Jujutsu on it.`,
      elsewhere: `The copy's ${relative} is a link or a file naming another repository, not a folder in the copy itself, so Outer does not run Jujutsu on it.`,
    })
  })
}

function copyEntryFailed(cause: TaskCopyEntryError) {
  return refused(cause.message)
}

function readCopyFile(root: string, relative: string) {
  return Effect.gen(function* () {
    const bytes = yield* readTaskCopyBytes({ root, relative }).pipe(
      Effect.mapError(copyEntryFailed),
    )
    if (bytes !== null) return Option.some(bytes)
    const entry = yield* taskCopyEntry({ root, relative }).pipe(
      Effect.mapError(copyEntryFailed),
    )
    if (entry.state === "missing") return Option.none<Uint8Array>()
    return yield* Effect.fail(
      refused(
        `The copy's ${relative} is not a plain file in the copy itself, such as a link or a hard link, so Outer does not read it.`,
      ),
    )
  })
}

export function taskCopyGit(copy: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fileSystem.realPath(copy)
    const gitDir = yield* confirmedDirectory(path.join(root, ".git"), {
      missing: "The copy's .git is missing, so Outer does not run Git on it.",
      elsewhere:
        "The copy's .git is not a folder in the copy itself, such as a link or a file naming another repository, so Outer does not run Git on it.",
    })
    const objects = yield* confirmedDirectory(path.join(gitDir, "objects"), {
      missing:
        "The copy's .git/objects is missing, so Outer does not run Git on it.",
      elsewhere:
        "The copy's .git/objects is not a folder in the copy itself, so Outer does not run Git on it.",
    })
    return {
      root,
      gitDir,
      gitPath: ".git",
      objects,
    } satisfies TaskCopyRepository
  })
}

export function taskCopyJujutsu(copy: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fileSystem.realPath(copy)
    yield* jujutsuFolder(root, ".jj")
    yield* jujutsuFolder(root, ".jj/repo")
    const store = yield* jujutsuFolder(root, ".jj/repo/store")
    const target = yield* readCopyFile(root, ".jj/repo/store/git_target")
    if (Option.isNone(target))
      return yield* Effect.fail(
        refused(
          "The copy's .jj/repo/store/git_target is missing, so Outer does not run Jujutsu on it.",
        ),
      )
    const named = path.resolve(
      store,
      new TextDecoder().decode(target.value).trim(),
    )
    const colocated = path.join(root, ".git")
    const internal = path.join(store, "git")
    if (named !== colocated && named !== internal)
      return yield* Effect.fail(
        refused(
          "The copy's Jujutsu store names a Git repository other than its own, so Outer does not run Jujutsu or Git on it.",
        ),
      )
    const gitDir = yield* confirmedDirectory(named, {
      missing:
        "The Git repository the copy's Jujutsu store uses is missing, so Outer does not run Jujutsu or Git on it.",
      elsewhere:
        "The Git repository the copy's Jujutsu store uses is not a folder in the copy itself, so Outer does not run Jujutsu or Git on it.",
    })
    const objects = yield* confirmedDirectory(path.join(gitDir, "objects"), {
      missing:
        "The copy's Git objects are missing, so Outer does not run Git on them.",
      elsewhere:
        "The copy's Git objects are not a folder in the copy itself, so Outer does not run Git on them.",
    })
    return {
      root,
      gitDir,
      gitPath: path.relative(root, gitDir),
      objects,
    } satisfies TaskCopyRepository
  })
}

export function readInTaskCopy(
  repository: TaskCopyRepository,
  relative: string,
) {
  return readCopyFile(repository.root, `${repository.gitPath}/${relative}`)
}

export function placeInTaskCopy(
  repository: TaskCopyRepository,
  relative: string,
  bytes: Uint8Array,
) {
  return replaceTaskCopyFile({
    root: repository.root,
    relative: `${repository.gitPath}/${relative}`,
    bytes,
    makeParents:
      relative.startsWith("objects/") || relative.startsWith("refs/"),
  }).pipe(Effect.mapError(copyEntryFailed))
}

export function removedFromTaskCopy(
  repository: TaskCopyRepository,
  relatives: ReadonlyArray<string>,
) {
  return Effect.forEach(
    relatives,
    (relative) =>
      removeTaskCopyEntry({
        root: repository.root,
        relative: `${repository.gitPath}/${relative}`,
      }),
    { discard: true },
  ).pipe(Effect.mapError(copyEntryFailed))
}

export function leavingIntentsToAdd<A, E, R>(
  repository: TaskCopyRepository,
  work: Effect.Effect<A, E, R>,
) {
  if (repository.gitPath !== ".git") return work
  return Effect.gen(function* () {
    const before = yield* readInTaskCopy(repository, "index").pipe(
      Effect.orElseSucceed(() => Option.none<Uint8Array>()),
    )
    if (Option.isNone(before)) return yield* work
    return yield* work.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const after = yield* readInTaskCopy(repository, "index")
          if (
            Option.isSome(after) &&
            !Buffer.from(after.value).equals(before.value) &&
            onlyIntentsToAddDiffer(before.value, after.value)
          )
            yield* placeInTaskCopy(repository, "index", before.value)
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Git's index in a Task's copy keeps the new files Outer's own Jujutsu command marked in it.",
              { copy: repository.root, message: cause.message },
            ),
          ),
        ),
      ),
    )
  })
}

function copyText(bytes: Option.Option<Uint8Array>) {
  return Option.map(bytes, (held) => new TextDecoder().decode(held).trim())
}

export function taskCopyHead(repository: TaskCopyRepository) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (yield* fileSystem.exists(path.join(repository.gitDir, "reftable")))
      return yield* Effect.fail(
        refused(
          "The copy's Git repository keeps its refs in a reftable, which Outer does not read from a Task's copy, so its HEAD cannot be found and it is not sealed.",
        ),
      )
    let named = "HEAD"
    for (let depth = 0; depth <= MOST_SYMBOLIC_REFS; depth += 1) {
      const text = copyText(yield* readInTaskCopy(repository, named))
      if (Option.isSome(text) && COPY_OBJECT_ID.test(text.value))
        return text.value
      if (Option.isNone(text) && named !== "HEAD") {
        const packed = copyText(
          yield* readInTaskCopy(repository, "packed-refs"),
        )
        for (const line of Option.getOrElse(packed, () => "").split("\n")) {
          const [object = "", name = ""] = line.trim().split(" ")
          if (name === named && COPY_OBJECT_ID.test(object)) return object
        }
        return yield* Effect.fail(
          refused(
            `The copy's HEAD names ${named}, which has no commit yet, so the copy is not sealed; commit on it or check out a commit.`,
          ),
        )
      }
      const ref = Option.isSome(text)
        ? /^ref: (.+)$/u.exec(text.value)?.[1]
        : undefined
      if (ref === undefined || !gitAcceptsRefName(ref))
        return yield* Effect.fail(
          refused(
            `The copy's ${named} is not a commit id or a ref git accepts, so the copy is not sealed.`,
          ),
        )
      named = ref
    }
    return yield* Effect.fail(
      refused(
        `The copy's HEAD goes through more than ${MOST_SYMBOLIC_REFS} symbolic refs, so the copy is not sealed.`,
      ),
    )
  })
}

function lensConfig(configured: string) {
  const entries = gitConfigEntries(configured)
  const last = (section: string, key: string) =>
    entries
      .filter((entry) => entry.section === section && entry.key === key)
      .at(-1)?.value
  const flag = (key: string, fallback: string) => {
    const value = last("core", key)?.toLowerCase()
    return value === "true" || value === "false" ? value : fallback
  }
  const sha256 = last("extensions", "objectformat")?.toLowerCase() === "sha256"
  return [
    "[core]",
    `\trepositoryformatversion = ${sha256 ? 1 : 0}`,
    "\tbare = false",
    `\tfilemode = ${flag("filemode", "true")}`,
    `\tignorecase = ${flag("ignorecase", "false")}`,
    `\tprecomposeunicode = ${flag("precomposeunicode", "false")}`,
    `\tsymlinks = ${flag("symlinks", "true")}`,
    "\tcheckStat = minimal",
    "\ttrustctime = false",
    "\thooksPath = /dev/null",
    "\tfsmonitor = false",
    "\tcommitGraph = false",
    ...(sha256 ? ["[extensions]", "\tobjectformat = sha256"] : []),
    "",
  ].join("\n")
}

type CopyLensInput = {
  readonly copy: TaskCopyRepository
  readonly custody: string
  readonly stores?: ReadonlyArray<string>
  readonly index?: boolean
  readonly person?: PersonCopySettings
}

const MOST_ALTERNATE_DEPTH = 5

function copyAlternates(repository: TaskCopyRepository) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const held = new Set<string>([repository.objects])
    let reached = [repository.objects]
    for (
      let depth = 0;
      depth < MOST_ALTERNATE_DEPTH && reached.length > 0;
      depth += 1
    ) {
      const next: Array<string> = []
      for (const store of reached) {
        const listed = yield* readCopyFile(
          repository.root,
          path.relative(
            repository.root,
            path.join(store, "info", "alternates"),
          ),
        )
        if (Option.isNone(listed)) continue
        for (const line of new TextDecoder().decode(listed.value).split("\n")) {
          const named = line.trim()
          if (named === "" || named.startsWith("#")) continue
          const real = named.startsWith('"')
            ? null
            : yield* fileSystem
                .realPath(path.resolve(store, named))
                .pipe(Effect.orElseSucceed(() => null))
          if (real === null || !real.startsWith(`${repository.gitDir}/`))
            return yield* Effect.fail(
              refused(
                `The copy's Git objects name another object store, ${named}, which is not a folder inside the copy's own ${repository.gitPath}, so Outer does not run Git on it.`,
              ),
            )
          if (held.has(real)) continue
          held.add(real)
          next.push(real)
        }
      }
      reached = next
    }
    return [...held].filter((store) => store !== repository.objects)
  })
}

export function openCopyLens(input: CopyLensInput) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const decoded = (bytes: Option.Option<Uint8Array>) =>
      Option.match(bytes, {
        onNone: () => "",
        onSome: (held) => new TextDecoder().decode(held),
      })
    const alternates = yield* copyAlternates(input.copy)
    const stores = yield* Effect.forEach(
      yield* Effect.filter(input.stores ?? [], (store) =>
        fileSystem.exists(store),
      ),
      (store) => fileSystem.realPath(store),
    )
    const configured = decoded(yield* readInTaskCopy(input.copy, "config"))
    const excluded = yield* readInTaskCopy(input.copy, "info/exclude")
    const indexBytes =
      input.index === true
        ? yield* readInTaskCopy(input.copy, "index")
        : Option.none<Uint8Array>()
    const gitDir = yield* Effect.acquireRelease(
      fileSystem.makeTempDirectory({
        directory: input.custody,
        prefix: "copy-lens-",
      }),
      (made) =>
        fileSystem.remove(made, { recursive: true }).pipe(Effect.ignore),
    )
    yield* fileSystem.makeDirectory(path.join(gitDir, "refs"))
    yield* fileSystem.makeDirectory(path.join(gitDir, "objects", "info"), {
      recursive: true,
    })
    yield* fileSystem.makeDirectory(path.join(gitDir, "info"))
    yield* fileSystem.writeFileString(
      path.join(gitDir, "HEAD"),
      "ref: refs/heads/outer-copy-lens\n",
    )
    yield* fileSystem.writeFileString(
      path.join(gitDir, "config"),
      lensConfig(configured),
    )
    yield* fileSystem.writeFileString(
      path.join(gitDir, "objects", "info", "alternates"),
      `${[...stores, input.copy.objects].join("\n")}\n`,
    )
    if (Option.isSome(excluded))
      yield* fileSystem.writeFile(
        path.join(gitDir, "info", "exclude"),
        withoutUnlandedExcludes(excluded.value),
      )
    const index = path.join(gitDir, "index")
    if (Option.isSome(indexBytes))
      yield* fileSystem.writeFile(index, indexBytes.value)
    return {
      gitDir: yield* fileSystem.realPath(gitDir),
      index: path.join(yield* fileSystem.realPath(gitDir), "index"),
      root: input.copy.root,
      reads: [
        ...stores,
        input.copy.objects,
        ...alternates,
        ...(input.person === undefined ? [] : [input.person.directory]),
      ],
      person: input.person,
      checked: copyAlternates(input.copy).pipe(
        Effect.mapError((cause) =>
          cause instanceof TaskCopyRefused
            ? cause
            : refused(
                "The copy's Git objects could not be read again before Git ran on them, so Outer does not run Git on it.",
              ),
        ),
        Effect.flatMap((now) =>
          now.length === alternates.length &&
          now.every((store) => alternates.includes(store))
            ? Effect.void
            : Effect.fail(
                refused(
                  "The copy's Git objects started naming another object store after Outer checked them, so Outer does not run Git on it.",
                ),
              ),
        ),
      ),
    } satisfies CopyLens
  })
}

export function confinedToLens<I extends CopyCommand>(
  lens: CopyLens,
  command: I,
  call: LensCall = {},
): I {
  const workTree = call.workTree === true
  return {
    ...command,
    cwd: workTree ? lens.root : lens.gitDir,
    env: { ...command.env, ...confinedEnvironment(lens.person) },
    before: lens.checked,
    sandbox: {
      localHttpPorts: [],
      readPaths: lens.reads,
      writePaths: [...(workTree ? [lens.gitDir] : []), ...(call.writes ?? [])],
    },
  }
}

export function confinedToCopy<I extends CopyCommand>(
  repository: TaskCopyRepository,
  command: I,
  person?: PersonCopySettings,
): I {
  return {
    ...command,
    cwd: repository.root,
    env: { ...command.env, ...confinedEnvironment(person) },
    sandbox: {
      localHttpPorts: [],
      readPaths: person === undefined ? [] : [person.directory],
    },
  }
}

export function withCopyLens<A, E, R>(
  input: CopyLensInput,
  use: (lens: CopyLens) => Effect.Effect<A, E, R>,
) {
  return Effect.scoped(Effect.flatMap(openCopyLens(input), use))
}

export function inCopyLens<I extends CopyCommand>(
  lens: CopyLens,
  command: I,
  call: LensCall = {},
): I {
  const confined = confinedToLens(lens, command, call)
  return {
    ...confined,
    env: { GIT_INDEX_FILE: lens.index, ...confined.env },
    args: [
      ...COPY_LENS_FLAGS,
      "--git-dir",
      lens.gitDir,
      ...(call.workTree === true ? ["--work-tree", lens.root] : []),
      ...command.args,
    ],
  }
}

export function leftOutSparsePatterns(leftOut: ReadonlyArray<string>) {
  return [
    "/*",
    ...leftOut.map(
      (folderPath) => `!/${folderPath.replace(/[\\*?[\]]/gu, "\\$&")}/`,
    ),
  ]
}

export function sparseCheckoutThroughLens<E, R>(input: {
  readonly copy: TaskCopyRepository
  readonly lens: CopyLens
  readonly leftOut: ReadonlyArray<string>
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<string, E, R>
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const patterns = leftOutSparsePatterns(input.leftOut)
    yield* input.run(["sparse-checkout", "set", "--no-cone", ...patterns])
    yield* placeInTaskCopy(
      input.copy,
      "info/sparse-checkout",
      new TextEncoder().encode(`${patterns.join("\n")}\n`),
    )
    return yield* placeInTaskCopy(
      input.copy,
      "index",
      yield* fileSystem.readFile(input.lens.index),
    )
  })
}

type LensGit<E, R> = (asked: {
  readonly args: ReadonlyArray<string>
  readonly stdin?: Uint8Array
  readonly untimed?: boolean
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly sandbox?: CopySandbox
}) => Effect.Effect<string, E, R>

const OLD_REPOSITORY_QUIRKS = [
  "zeroPaddedFilemode",
  "badTimezone",
  "missingSpaceBeforeDate",
  "badDate",
  "missingEmail",
  "badEmail",
  "badName",
  "nulInCommit",
]

const PACK_NAME = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const PACK_INDEX_HEADER_BYTES = 8
const PACK_INDEX_FANOUT_BYTES = 256 * 4

function packIndexNames(bytes: Uint8Array, hashBytes: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    bytes.byteLength < PACK_INDEX_HEADER_BYTES + PACK_INDEX_FANOUT_BYTES ||
    view.getUint32(0) !== 0xff744f63 ||
    view.getUint32(4) !== 2
  )
    return null
  const count = view.getUint32(PACK_INDEX_HEADER_BYTES + 255 * 4)
  const start = PACK_INDEX_HEADER_BYTES + PACK_INDEX_FANOUT_BYTES
  if (bytes.byteLength < start + count * hashBytes) return null
  const names = new Set<string>()
  for (let at = 0; at < count; at += 1)
    names.add(
      Buffer.from(
        bytes.subarray(start + at * hashBytes, start + (at + 1) * hashBytes),
      ).toString("hex"),
    )
  return names
}

const PATH_IGNORABLES = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu

function insideJujutsuFolder(changed: string) {
  return changed.split("/").some(
    (part) =>
      part
        .normalize("NFC")
        .replace(PATH_IGNORABLES, "")
        .replace(/[. ]+$/u, "")
        .toLowerCase() === ".jj",
  )
}

function transferRefused(message: string) {
  return refused(
    `${message} The Task's copy is not sealed; nothing of it reached the folder.`,
  )
}

export function transferredIntoCustody<E, R>(input: {
  readonly lens: CopyLens
  readonly custody: string
  readonly scratch: string
  readonly commits: ReadonlyArray<string>
  readonly held: ReadonlyArray<string>
  readonly git: LensGit<E, R>
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const hashBytes = (input.commits[0]?.length ?? 40) / 2
    const candidates = [...new Set(input.held)]
    const answered =
      candidates.length === 0
        ? []
        : (yield* input.git({
            args: [
              "--no-replace-objects",
              "--git-dir",
              input.custody,
              "cat-file",
              "--batch-check=%(objecttype)",
            ],
            stdin: new TextEncoder().encode(
              candidates.map((commit) => `${commit}\n`).join(""),
            ),
          })).split("\n")
    const excluded = candidates.filter(
      (_, index) => answered[index] === "commit",
    )
    if (input.commits.every((commit) => excluded.includes(commit)))
      return { excluded, objects: [] }
    const revisions = [
      ...input.commits,
      ...excluded.map((commit) => `^${commit}`),
    ]
    const packed = yield* input.git(
      inCopyLens(input.lens, {
        untimed: true,
        args: [
          "pack-objects",
          "--revs",
          "-q",
          path.join(input.lens.gitDir, "transfer"),
        ],
        stdin: new TextEncoder().encode(
          revisions.map((line) => `${line}\n`).join(""),
        ),
      }),
    )
    if (!PACK_NAME.test(packed))
      return yield* Effect.fail(
        transferRefused(
          "Git did not name the pack it made of the Task's copy.",
        ),
      )
    const made = path.join(input.lens.gitDir, `transfer-${packed}.pack`)
    const linked = yield* fileSystem.readLink(made).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (linked)
      return yield* Effect.fail(
        transferRefused("The pack made of the Task's copy is a link."),
      )
    return yield* Effect.acquireUseRelease(
      fileSystem.makeTempDirectory({
        directory: input.scratch,
        prefix: "transfer-",
      }),
      (scratch) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(
            path.join(scratch, "objects", "info"),
            {
              recursive: true,
            },
          )
          yield* fileSystem.makeDirectory(path.join(scratch, "objects", "pack"))
          yield* fileSystem.makeDirectory(path.join(scratch, "refs"))
          yield* fileSystem.writeFileString(
            path.join(scratch, "HEAD"),
            "ref: refs/heads/transfer\n",
          )
          yield* fileSystem.writeFileString(
            path.join(scratch, "config"),
            hashBytes === 32
              ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
              : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
          )
          yield* fileSystem.writeFileString(
            path.join(scratch, "objects", "info", "alternates"),
            `${path.join(input.custody, "objects")}\n`,
          )
          const name = packed
          const received = path.join(
            scratch,
            "objects",
            "pack",
            `pack-${name}.pack`,
          )
          yield* fileSystem.rename(made, received)
          const indexed = yield* input.git({
            untimed: true,
            args: [
              "--git-dir",
              scratch,
              "index-pack",
              `--strict=${OLD_REPOSITORY_QUIRKS.map((quirk) => `${quirk}=warn`).join(",")}`,
              received,
            ],
          })
          if (indexed !== name)
            return yield* Effect.fail(
              transferRefused(
                "Git did not index the objects taken from the Task's copy.",
              ),
            )
          const packFolder = path.join(scratch, "objects", "pack")
          const names = packIndexNames(
            yield* fileSystem.readFile(
              path.join(packFolder, `pack-${name}.idx`),
            ),
            hashBytes,
          )
          const listed = (yield* input.git({
            untimed: true,
            args: [
              "--no-replace-objects",
              "--git-dir",
              scratch,
              "rev-list",
              "--objects",
              "--no-object-names",
              "--missing=print",
              ...input.commits,
              "--not",
              ...excluded,
              "--",
            ],
          }))
            .split("\n")
            .filter((line) => line !== "")
          const missing = listed.filter((line) => line.startsWith("?"))
          if (names === null || missing.length > 0)
            return yield* Effect.fail(
              transferRefused(
                "The commit the Task's copy names is not whole when its objects are checked against their names: the copy holds an object stored under a name its content does not have.",
              ),
            )
          const reachedOutside = listed.filter(
            (line) => !names.has(line.slice(0, hashBytes * 2)),
          )
          if (reachedOutside.length > 0)
            return yield* Effect.fail(
              transferRefused(
                "The commit the Task's copy names reaches objects its copy did not hold.",
              ),
            )
          const touched = (yield* input.git({
            untimed: true,
            args: [
              "--no-replace-objects",
              "--git-dir",
              scratch,
              "log",
              "--format=",
              "--name-only",
              "-z",
              "-m",
              "--no-renames",
              ...input.commits,
              "--not",
              ...excluded,
              "--",
            ],
          }))
            .split("\0")
            .map((line) => line.replace(/^\n+/u, ""))
            .filter((line) => line !== "")
          const reserved = touched.find(insideJujutsuFolder)
          if (reserved !== undefined)
            return yield* Effect.fail(
              transferRefused(
                `The Task's change adds or changes ${reserved}, inside a .jj folder, which Jujutsu reads as its own settings, so Outer does not take it into the folder. Take that .jj folder out of the change, then merge again.`,
              ),
            )
          const objects = listed.map((line) => line.slice(0, hashBytes * 2))
          const custodyPacks = path.join(input.custody, "objects", "pack")
          yield* fileSystem.makeDirectory(custodyPacks, { recursive: true })
          for (const suffix of ["rev", "pack", "idx"]) {
            const file = `pack-${name}.${suffix}`
            if (yield* fileSystem.exists(path.join(packFolder, file)))
              yield* fileSystem.rename(
                path.join(packFolder, file),
                path.join(custodyPacks, file),
              )
          }
          return { excluded, objects }
        }),
      (scratch) =>
        fileSystem.remove(scratch, { recursive: true }).pipe(Effect.ignore),
    )
  })
}

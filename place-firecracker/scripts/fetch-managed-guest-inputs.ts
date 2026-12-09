import { gunzipSync } from "node:zlib"
import {
  mergeDebianCandidates,
  parseDebianPackagesIndex,
  parseDebianReleaseSha256,
  requireResolvedDebianClosure,
  resolveDebianClosure,
} from "@outermachines/visor/apple/linux-template/debian"
import { Data, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { FetchHttpClient, HttpClient } from "effect/http"
import { vmBaseToolsArchives } from "@outer/services/place"
import {
  MANAGED_GUEST_BUILD_INPUTS_FILE,
  MANAGED_GUEST_BUILDER_PACKAGES,
  MANAGED_GUEST_EXCLUDED_PACKAGES,
  managedGuestImagePackages,
  MANAGED_GUEST_UBUNTU_COMPONENTS,
  MANAGED_GUEST_UBUNTU_ROOT,
  MANAGED_GUEST_UBUNTU_SNAPSHOT_URL,
  managedGuestUbuntuArchiveUrl,
  MANAGED_GUEST_UBUNTU_SUITES,
  ManagedGuestBuildInputsSchema,
  lockManagedGuestBuildInputs,
  managedGuestDebianArchitecture,
  managedGuestUbuntuIndexPath,
  managedGuestUbuntuReleasePath,
} from "@outermachines/visor/firecracker/guest-inputs"
import * as Crypto from "@outer/utils/crypto"
import { FIRECRACKER_GUEST_PACKAGES } from "#firecracker/guest-recipe"
import * as Hex from "effect/encoding/Hex"
import * as BunServices from "@outer/utils/bun-services"

class FetchInputsError extends Data.TaggedError("FetchInputsError")<{
  readonly message: string
}> {}

const fail = (message: string) => Effect.fail(new FetchInputsError({ message }))

const http = Effect.map(HttpClient.HttpClient, (client) =>
  client.pipe(HttpClient.followRedirects(10), HttpClient.filterStatusOk),
)

const retryingFlaps = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry(
      Schedule.min([
        Schedule.exponential("2 seconds"),
        Schedule.spaced("30 seconds"),
      ]).pipe(Schedule.upTo({ duration: "10 minutes" })),
    ),
  )

const getBytes = (url: string) =>
  Effect.gen(function* () {
    const response = yield* (yield* http).get(url)
    return new Uint8Array(yield* response.arrayBuffer)
  }).pipe(retryingFlaps)

const fileMatches = (target: string, sha256Hex: string, bytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (!(yield* fs.exists(target))) return false
    const content = yield* fs.readFile(target)
    const digest = yield* Crypto.Crypto.use((crypto) =>
      crypto.digest("SHA-256", content),
    )
    return Hex.encode(digest) === sha256Hex && content.byteLength === bytes
  })

const download = (input: {
  readonly url: string
  readonly mirrorUrl?: string
  readonly target: string
  readonly sha256Hex: string
  readonly bytes: number
}) =>
  Effect.gen(function* () {
    if (yield* fileMatches(input.target, input.sha256Hex, input.bytes))
      return undefined
    const fs = yield* FileSystem
    const path = yield* Path
    const partial = `${input.target}.partial`
    yield* fs.makeDirectory(path.dirname(input.target), { recursive: true })
    const client = yield* http
    const response = yield* Effect.firstSuccessOf(
      [
        input.url,
        ...(input.mirrorUrl === undefined ? [] : [input.mirrorUrl]),
      ].map((url) => client.get(url)),
    )
    yield* Stream.run(response.stream, fs.sink(partial))
    if (!(yield* fileMatches(partial, input.sha256Hex, input.bytes))) {
      yield* fs.remove(partial, { force: true })
      return yield* fail(
        `${input.url} does not match its pinned sha256 ${input.sha256Hex} and size ${String(input.bytes)}.`,
      )
    }
    return yield* fs.rename(partial, input.target)
  }).pipe(retryingFlaps)

const lockedRelease = (
  inputsRoot: string,
  architecture: "arm64" | "x64",
  suite: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const relative = managedGuestUbuntuReleasePath(suite)
    const lock = yield* fs
      .readFileString(path.join(inputsRoot, MANAGED_GUEST_BUILD_INPUTS_FILE))
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(ManagedGuestBuildInputsSchema),
          ),
        ),
        Effect.option,
      )
    const locked =
      Option.isSome(lock) && lock.value.architecture === architecture
        ? lock.value.indexes.find((file) => file.path === relative)
        : undefined
    const target = path.join(inputsRoot, relative)
    return locked !== undefined &&
      (yield* fileMatches(
        target,
        locked.sha256Digest.slice("sha256:".length),
        locked.bytes,
      ))
      ? Option.some(yield* fs.readFile(target))
      : Option.none<Uint8Array>()
  })

const fetchUbuntu = (
  inputsRoot: string,
  architecture: "arm64" | "x64",
  plan: boolean,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const kept: Array<string> = []
    const indexed = yield* Effect.forEach(
      MANAGED_GUEST_UBUNTU_SUITES,
      (suite) =>
        Effect.gen(function* () {
          const locked = plan
            ? Option.none<Uint8Array>()
            : yield* lockedRelease(inputsRoot, architecture, suite)
          const release = Option.isSome(locked)
            ? locked.value
            : yield* getBytes(
                `${MANAGED_GUEST_UBUNTU_SNAPSHOT_URL}/dists/${suite}/InRelease`,
              )
          const releasePath = managedGuestUbuntuReleasePath(suite)
          if (!plan) {
            yield* fs.makeDirectory(
              path.dirname(path.join(inputsRoot, releasePath)),
              { recursive: true },
            )
            yield* fs.writeFile(path.join(inputsRoot, releasePath), release)
          }
          kept.push(releasePath)
          const hashes = parseDebianReleaseSha256(
            new TextDecoder().decode(release),
          )
          return yield* Effect.forEach(
            MANAGED_GUEST_UBUNTU_COMPONENTS,
            (component) =>
              Effect.gen(function* () {
                const relative = `${component}/binary-${managedGuestDebianArchitecture(architecture)}/Packages.gz`
                const entry = hashes.find((file) => file.path === relative)
                if (entry === undefined)
                  return yield* fail(
                    `${suite} InRelease does not list ${relative}.`,
                  )
                const indexPath = managedGuestUbuntuIndexPath(
                  architecture,
                  suite,
                  component,
                )
                const target = path.join(
                  inputsRoot,
                  plan ? `${indexPath}.plan` : indexPath,
                )
                yield* download({
                  url: `${MANAGED_GUEST_UBUNTU_SNAPSHOT_URL}/dists/${suite}/${relative}`,
                  target,
                  sha256Hex: entry.sha256,
                  bytes: entry.bytes,
                })
                kept.push(indexPath)
                const compressed = yield* fs.readFile(target)
                if (plan) yield* fs.remove(target)
                const text = yield* Effect.try({
                  try: () => new TextDecoder().decode(gunzipSync(compressed)),
                  catch: () =>
                    new FetchInputsError({
                      message: `${target} is not valid gzip data.`,
                    }),
                })
                return parseDebianPackagesIndex({ text, suite, component })
              }),
          )
        }),
    )
    const candidates = mergeDebianCandidates(
      indexed.flat(2),
      managedGuestDebianArchitecture(architecture),
    )
    const base = [...candidates.values()]
      .filter((entry) => entry.essential || entry.priority === "required")
      .map((entry) => entry.name)
    const packages = yield* requireResolvedDebianClosure(
      resolveDebianClosure({
        candidates,
        roots: [
          ...base,
          ...managedGuestImagePackages(FIRECRACKER_GUEST_PACKAGES),
          ...MANAGED_GUEST_BUILDER_PACKAGES,
        ],
      }),
    )
    const excluded = packages.filter((entry) =>
      MANAGED_GUEST_EXCLUDED_PACKAGES.some((name) => name === entry.name),
    )
    if (excluded.length > 0)
      return yield* fail(
        `Excluded packages entered the dependency closure: ${excluded.map((entry) => entry.name).join(", ")}.`,
      )
    if (!plan)
      yield* Effect.forEach(
        packages,
        (entry) =>
          download({
            url: `${MANAGED_GUEST_UBUNTU_SNAPSHOT_URL}/${entry.filename}`,
            mirrorUrl: `${managedGuestUbuntuArchiveUrl(architecture)}/${entry.filename}`,
            target: path.join(
              inputsRoot,
              MANAGED_GUEST_UBUNTU_ROOT,
              entry.filename,
            ),
            sha256Hex: entry.sha256,
            bytes: entry.size,
          }),
        { concurrency: 8 },
      )
    for (const entry of packages)
      kept.push(`${MANAGED_GUEST_UBUNTU_ROOT}/${entry.filename}`)
    for (const archive of vmBaseToolsArchives(
      managedGuestDebianArchitecture(architecture),
    )) {
      if (!plan)
        yield* download({
          url: archive.url,
          target: path.join(inputsRoot, archive.inputPath),
          sha256Hex: archive.sha256,
          bytes: archive.bytes,
        })
      kept.push(archive.inputPath)
    }
    return { kept, packages }
  })

const pruneUnlisted = (inputsRoot: string, kept: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const keep = new Set([...kept, MANAGED_GUEST_BUILD_INPUTS_FILE])
    for (const entry of yield* fs.readDirectory(inputsRoot, {
      recursive: true,
    })) {
      const relative = entry.split(path.sep).join("/")
      const info = yield* fs.stat(path.join(inputsRoot, entry))
      if (info.type === "File" && !keep.has(relative))
        yield* fs.remove(path.join(inputsRoot, entry))
    }
  })

const ArgumentsSchema = Schema.Union([
  Schema.Tuple([
    Schema.Literal("--architecture"),
    Schema.Literals(["arm64", "x64"]),
    Schema.Literal("--inputs-root"),
    Schema.NonEmptyString,
  ]),
  Schema.Tuple([
    Schema.Literal("--architecture"),
    Schema.Literals(["arm64", "x64"]),
    Schema.Literal("--plan"),
  ]),
])

const program = Effect.gen(function* () {
  const fs = yield* FileSystem
  const path = yield* Path
  const arguments_ = yield* Schema.decodeUnknownEffect(ArgumentsSchema)(
    process.argv.slice(2),
  ).pipe(
    Effect.mapError(
      () =>
        new FetchInputsError({
          message:
            "usage: fetch-managed-guest-inputs --architecture arm64|x64 (--inputs-root <directory> | --plan)",
        }),
    ),
  )
  const architecture = arguments_[1]
  if (arguments_[2] === "--plan") {
    const planned = yield* fs.makeTempDirectoryScoped({
      prefix: "outer-fc-inputs-plan-",
    })
    const ubuntu = yield* fetchUbuntu(planned, architecture, true)
    process.stdout.write(
      `${JSON.stringify({ plan: true, architecture, packages: ubuntu.packages.length, packageDownloadMiB: Math.ceil(ubuntu.packages.reduce((total, entry) => total + entry.size, 0) / 1_048_576), packageInstalledMiB: Math.ceil(ubuntu.packages.reduce((total, entry) => total + entry.installedSizeKiB, 0) / 1024) })}\n`,
    )
    return
  }
  const inputsRoot = path.resolve(arguments_[3])
  yield* fs.makeDirectory(inputsRoot, { recursive: true })
  const ubuntu = yield* fetchUbuntu(inputsRoot, architecture, false)
  yield* pruneUnlisted(inputsRoot, ubuntu.kept)
  const locked = yield* lockManagedGuestBuildInputs({
    inputsRoot,
    architecture,
    recipePackages: FIRECRACKER_GUEST_PACKAGES,
  })
  process.stdout.write(
    `${JSON.stringify({ architecture, inputsRoot, packages: locked.packages.length })}\n`,
  )
})

Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
        BunServices.layer,
      ),
    ),
  ),
).catch((error: Error) => {
  process.stderr.write(`${String(error)}\n`)
  process.exitCode = 1
})

#!/usr/bin/env bun
import { gunzipSync } from "node:zlib"
import { Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { FetchHttpClient, HttpClient } from "effect/http"
import { vmBaseToolsArchives } from "@outer/services/place"
import { digestFile } from "@outermachines/visor/apple/digest"
import {
  APPLE_LINUX_BUILDER_PACKAGES,
  APPLE_LINUX_TEMPLATE_EXCLUDED_PACKAGES,
} from "@outermachines/visor/apple/linux-template/build"
import {
  mergeDebianCandidates,
  parseDebianPackagesIndex,
  parseDebianReleaseSha256,
  requireResolvedDebianClosure,
  resolveDebianClosure,
} from "@outermachines/visor/apple/linux-template/debian"
import {
  APPLE_LINUX_BUILD_INPUTS_FILE,
  AppleLinuxBuildInputsSchema,
  APPLE_LINUX_UBUNTU_ARCHITECTURE,
  APPLE_LINUX_UBUNTU_COMPONENTS,
  APPLE_LINUX_UBUNTU_ROOT,
  APPLE_LINUX_UBUNTU_ARCHIVE_URL,
  APPLE_LINUX_UBUNTU_SNAPSHOT_URL,
  APPLE_LINUX_UBUNTU_SUITES,
  appleLinuxUbuntuIndexPath,
  appleLinuxUbuntuReleasePath,
  lockAppleLinuxBuildInputs,
} from "@outermachines/visor/apple/linux-template/inputs"
import * as BunServices from "@outer/utils/bun-services"
import {
  APPLE_LINUX_EXTRA_INPUT_ROOTS,
  APPLE_LINUX_TEMPLATE_PACKAGES,
} from "#apple-virtualization/linux-template"

const fail = (message: string) => Effect.fail(new Error(message))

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
    const client = yield* http
    const response = yield* client.get(url)
    return new Uint8Array(yield* response.arrayBuffer)
  }).pipe(retryingFlaps)

const writeBytes = (target: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFile(target, bytes)
  })

const matchesFile = (target: string, sha256Hex: string, bytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (!(yield* fs.exists(target))) return false
    const actual = yield* digestFile({ path: target })
    return actual.digest === `sha256:${sha256Hex}` && actual.bytes === bytes
  })

const download = (input: {
  readonly url: string
  readonly mirrorUrl?: string
  readonly target: string
  readonly sha256Hex: string
  readonly bytes: number
}) =>
  Effect.gen(function* () {
    if (yield* matchesFile(input.target, input.sha256Hex, input.bytes)) return
    const fs = yield* FileSystem
    const path = yield* Path
    const client = yield* http
    const partial = `${input.target}.partial`
    yield* fs.makeDirectory(path.dirname(input.target), { recursive: true })
    const response = yield* Effect.firstSuccessOf(
      [
        input.url,
        ...(input.mirrorUrl === undefined ? [] : [input.mirrorUrl]),
      ].map((url) => client.get(url)),
    )
    yield* Stream.run(response.stream, fs.sink(partial))
    if (!(yield* matchesFile(partial, input.sha256Hex, input.bytes))) {
      yield* fs.remove(partial, { force: true })
      yield* fail(
        `${input.url} does not match its published sha256 ${input.sha256Hex} and size ${String(input.bytes)}.`,
      )
    }
    yield* fs.rename(partial, input.target)
  }).pipe(retryingFlaps)

const lockedRelease = (inputsRoot: string, suite: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const relative = appleLinuxUbuntuReleasePath(suite)
    const lock = yield* fs
      .readFileString(path.join(inputsRoot, APPLE_LINUX_BUILD_INPUTS_FILE))
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(AppleLinuxBuildInputsSchema),
          ),
        ),
        Effect.option,
      )
    const locked = Option.isSome(lock)
      ? lock.value.indexes.find((file) => file.path === relative)
      : undefined
    const target = path.join(inputsRoot, relative)
    return locked !== undefined &&
      (yield* matchesFile(
        target,
        locked.sha256Digest.slice("sha256:".length),
        locked.bytes,
      ))
      ? Option.some(yield* fs.readFile(target))
      : Option.none<Uint8Array>()
  })

const fetchUbuntu = (inputsRoot: string, plan: boolean) =>
  Effect.gen(function* () {
    const path = yield* Path
    const kept: Array<string> = []
    const indexed = yield* Effect.forEach(APPLE_LINUX_UBUNTU_SUITES, (suite) =>
      Effect.gen(function* () {
        const locked = plan
          ? Option.none<Uint8Array>()
          : yield* lockedRelease(inputsRoot, suite)
        const release = Option.isSome(locked)
          ? locked.value
          : yield* getBytes(
              `${APPLE_LINUX_UBUNTU_SNAPSHOT_URL}/dists/${suite}/InRelease`,
            )
        if (!plan)
          yield* writeBytes(
            path.join(inputsRoot, appleLinuxUbuntuReleasePath(suite)),
            release,
          )
        kept.push(appleLinuxUbuntuReleasePath(suite))
        const hashes = parseDebianReleaseSha256(
          new TextDecoder().decode(release),
        )
        return yield* Effect.forEach(
          APPLE_LINUX_UBUNTU_COMPONENTS,
          (component) =>
            Effect.gen(function* () {
              const relative = `${component}/binary-${APPLE_LINUX_UBUNTU_ARCHITECTURE}/Packages.gz`
              const entry = hashes.find((file) => file.path === relative)
              if (entry === undefined)
                return yield* fail(
                  `${suite} InRelease does not list ${relative}.`,
                )
              const target = path.join(
                inputsRoot,
                appleLinuxUbuntuIndexPath(suite, component),
              )
              yield* download({
                url: `${APPLE_LINUX_UBUNTU_SNAPSHOT_URL}/dists/${suite}/${relative}`,
                target: plan ? `${target}.plan` : target,
                sha256Hex: entry.sha256,
                bytes: entry.bytes,
              })
              kept.push(appleLinuxUbuntuIndexPath(suite, component))
              const fs = yield* FileSystem
              const compressed = yield* fs.readFile(
                plan ? `${target}.plan` : target,
              )
              if (plan) yield* fs.remove(`${target}.plan`)
              const text = yield* Effect.try({
                try: () => new TextDecoder().decode(gunzipSync(compressed)),
                catch: () => new Error(`${target} is not valid gzip data.`),
              })
              return parseDebianPackagesIndex({ text, suite, component })
            }),
        )
      }),
    )
    const candidates = mergeDebianCandidates(
      indexed.flat(2),
      APPLE_LINUX_UBUNTU_ARCHITECTURE,
    )
    const base = [...candidates.values()]
      .filter((entry) => entry.essential || entry.priority === "required")
      .map((entry) => entry.name)
    const packages = yield* requireResolvedDebianClosure(
      resolveDebianClosure({
        candidates,
        roots: [
          ...base,
          "apt",
          ...APPLE_LINUX_TEMPLATE_PACKAGES,
          ...APPLE_LINUX_BUILDER_PACKAGES,
        ],
      }),
    )
    const excluded = packages.filter((entry) =>
      APPLE_LINUX_TEMPLATE_EXCLUDED_PACKAGES.some(
        (name) => name === entry.name,
      ),
    )
    if (excluded.length > 0)
      return yield* fail(
        `Excluded packages entered the dependency closure: ${excluded.map((entry) => entry.name).join(", ")}.`,
      )
    if (plan) return { kept, packages }
    yield* Effect.forEach(
      packages,
      (entry) =>
        download({
          url: `${APPLE_LINUX_UBUNTU_SNAPSHOT_URL}/${entry.filename}`,
          mirrorUrl: `${APPLE_LINUX_UBUNTU_ARCHIVE_URL}/${entry.filename}`,
          target: path.join(
            inputsRoot,
            APPLE_LINUX_UBUNTU_ROOT,
            entry.filename,
          ),
          sha256Hex: entry.sha256,
          bytes: entry.size,
        }),
      { concurrency: 8 },
    )
    for (const entry of packages)
      kept.push(`${APPLE_LINUX_UBUNTU_ROOT}/${entry.filename}`)
    for (const archive of vmBaseToolsArchives("arm64")) {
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
    const keep = new Set([...kept, APPLE_LINUX_BUILD_INPUTS_FILE])
    for (const entry of yield* fs.readDirectory(inputsRoot, {
      recursive: true,
    })) {
      const relative = entry.split(path.sep).join("/")
      const info = yield* fs.stat(path.join(inputsRoot, entry))
      if (info.type === "File" && !keep.has(relative))
        yield* fs.remove(path.join(inputsRoot, entry))
    }
  })

function usage(): never {
  process.stderr.write(
    "usage: bun scripts/fetch-linux-build-inputs.ts --inputs-root <directory> [--plan]\n",
  )
  process.exit(64)
}

const program = Effect.gen(function* () {
  const path = yield* Path
  const fs = yield* FileSystem
  const [flag, value, mode] = process.argv.slice(2)
  if (
    flag !== "--inputs-root" ||
    value === undefined ||
    (mode !== undefined && mode !== "--plan")
  )
    usage()
  const plan = mode === "--plan"
  const inputsRoot = path.resolve(value)
  yield* fs.makeDirectory(inputsRoot, { recursive: true })
  const ubuntu = yield* fetchUbuntu(inputsRoot, plan)
  const summary = {
    inputsRoot,
    packages: ubuntu.packages.length,
    packageDownloadMiB: Math.ceil(
      ubuntu.packages.reduce((total, entry) => total + entry.size, 0) /
        1_048_576,
    ),
    packageInstalledMiB: Math.ceil(
      ubuntu.packages.reduce(
        (total, entry) => total + entry.installedSizeKiB,
        0,
      ) / 1024,
    ),
  }
  if (!plan) {
    yield* pruneUnlisted(inputsRoot, ubuntu.kept)
    yield* lockAppleLinuxBuildInputs(inputsRoot, APPLE_LINUX_EXTRA_INPUT_ROOTS)
  }
  process.stdout.write(`${JSON.stringify({ plan, ...summary })}\n`)
})

Effect.runPromise(
  program.pipe(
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

import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { spawnBunProcessSync } from "@outer/process-environment/native"
import { runtimePackPrivateHttpHost } from "@outer/services/runtime-executable"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import {
  hashManagedGuestFile,
  ManagedGuestImageManifestSchema,
  readManagedGuestInputText,
} from "@outermachines/visor/firecracker/guest-image"
import { loadFirecrackerManagedImage } from "@outermachines/visor/firecracker/image-runtime"
import { FIRECRACKER_BROKER_PROTOCOL } from "@outermachines/visor/firecracker/protocol"

const MANIFEST_NAME = "firecracker.json"

type HeldFileWanted = {
  readonly sha256: string
  readonly bytes: number
  readonly name: string
  readonly target: string
}

const hexOf = (digest: string) => digest.slice("sha256:".length)

const heldFileUsable = (candidate: string, bytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(candidate)
    return (
      info.type === "File" &&
      Number(info.size) === bytes &&
      Option.getOrUndefined(info.uid) === process.getuid?.() &&
      (info.mode & 0o022) === 0 &&
      (yield* fs.realPath(candidate)) === candidate
    )
  }).pipe(Effect.orElseSucceed(() => false))

const copyHeldFile = (
  candidates: ReadonlyArray<string>,
  wanted: HeldFileWanted,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    for (const candidate of candidates) {
      if (!(yield* heldFileUsable(candidate, wanted.bytes))) continue
      const copied = yield* fs.copyFile(candidate, wanted.target).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      const actual = copied
        ? yield* hashManagedGuestFile(wanted.target, wanted.bytes).pipe(
            Effect.option,
          )
        : Option.none()
      if (
        Option.isSome(actual) &&
        actual.value.sha256 === wanted.sha256 &&
        actual.value.bytes === wanted.bytes
      )
        return true
      yield* fs.remove(wanted.target, { force: true }).pipe(Effect.ignore)
    }
    return false
  })

const executableRoles = new Set(["broker", "worker", "network"])

const releasePathsOf = (file: BundleFile) =>
  executableRoles.has(file.role)
    ? [file.role]
    : file.role === "image"
      ? [`image/${file.name}`]
      : []

export const FIRECRACKER_UPSTREAM_RELEASE = "v1.13.2"
export const FIRECRACKER_UPSTREAM_AARCH64_SHA256 =
  "a64c0b913b29b8ea4b5990ecb94a92cb7cb4eb850015b69aa1680d25d9cb41bf"
export const FIRECRACKER_UPSTREAM_AARCH64_BYTES = 7_235_196
export const FIRECRACKER_UPSTREAM_X86_64_SHA256 =
  "a6db3b451f500dfd82989447febf54b5c8bb8929e4ee7c7f84a9695f130da547"
export const FIRECRACKER_UPSTREAM_X86_64_BYTES = 7_543_731

const firecrackerUpstreamArchitecture = (architecture: "arm64" | "x64") =>
  architecture === "arm64" ? "aarch64" : "x86_64"

const BundleFileSchema = Schema.Struct({
  role: Schema.Literals([
    "kernel",
    "broker",
    "worker",
    "network",
    "rootfs",
    "image",
    "firecracker-release",
  ]),
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]+$/u)),
  path: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u)),
  bytes: Schema.Number,
})
type BundleFile = typeof BundleFileSchema.Type

const BundleManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal("outer.release-server-firecracker.v1"),
    pluginVersion: Schema.String,
    brokerProtocol: Schema.String,
    architectures: Schema.Record(
      Schema.String,
      Schema.Struct({ files: Schema.Array(BundleFileSchema) }),
    ),
  }),
)

const reachableAddress = (address: URL) =>
  Effect.gen(function* () {
    if (
      address.protocol === "https:" ||
      (address.protocol === "http:" &&
        runtimePackPrivateHttpHost(address.hostname))
    )
      return address
    return yield* Effect.fail(
      new Error(
        "A plain http:// release server must be this computer or a Tailscale address; use https:// anywhere else.",
      ),
    )
  })

const manifestAddress = (packFeed: string) =>
  Effect.gen(function* () {
    const folder = yield* Effect.try({
      try: () => new URL(packFeed.endsWith("/") ? packFeed : `${packFeed}/`),
      catch: () => new Error(`${packFeed} is not a runtime pack address.`),
    })
    return yield* reachableAddress(new URL(MANIFEST_NAME, folder))
  })

const fetchFrom = (url: URL) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(url, {
          redirect: url.protocol === "https:" ? "follow" : "error",
        }),
      catch: (cause) =>
        new Error(`${url.href} could not be reached.`, { cause }),
    })
    if (response.redirected && !response.url.startsWith("https:"))
      return yield* Effect.fail(
        new Error(`${url.href} redirected away from https.`),
      )
    return response
  })

const download = (url: URL, file: BundleFile, target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const response = yield* fetchFrom(url)
    if (!response.ok || response.body === null)
      return yield* Effect.fail(
        new Error(`${url.href} answered HTTP ${response.status}.`),
      )
    const hash = new Bun.CryptoHasher("sha256")
    const staged = `${target}.download`
    const writer = Bun.file(staged).writer()
    let received = 0
    let reported = 0
    yield* Effect.tryPromise({
      try: async () => {
        for await (const chunk of response.body!) {
          received += chunk.byteLength
          if (received > file.bytes)
            throw new Error(`${url.href} is larger than its listed size.`)
          hash.update(chunk)
          await writer.write(chunk)
          if (
            received - reported >= 64 * 1024 * 1024 ||
            received === file.bytes
          ) {
            reported = received
            process.stdout.write(
              `${JSON.stringify({ downloading: file.name, receivedBytes: received, totalBytes: file.bytes })}\n`,
            )
          }
        }
        await writer.end()
      },
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    })
    const digest = `sha256:${hash.digest("hex")}`
    if (received !== file.bytes || digest !== file.sha256)
      return yield* Effect.fail(
        new Error(`${file.name} does not match the release server's checksum.`),
      )
    yield* fs.rename(staged, target)
    if (executableRoles.has(file.role)) yield* fs.chmod(target, 0o755)
    return digest
  })

const fetchManifest = (packFeed: string) =>
  Effect.gen(function* () {
    const manifestUrl = yield* manifestAddress(packFeed)
    const manifestResponse = yield* fetchFrom(manifestUrl)
    if (!manifestResponse.ok)
      return yield* Effect.fail(
        new Error(
          `${manifestUrl.href} answered HTTP ${manifestResponse.status}; this release server hosts no Firecracker bundle.`,
        ),
      )
    const manifest = yield* Schema.decodeUnknownEffect(BundleManifestSchema)(
      yield* Effect.promise(() => manifestResponse.text()),
    )
    return { manifestUrl, manifest }
  })

export type FirecrackerShippedParts = {
  readonly broker: string
  readonly worker: string
  readonly network: string
  readonly imageManifest: string
}

export const FIRECRACKER_PART_ABSENT = "none"

export const readFirecrackerShippedParts = (input: {
  readonly packFeed: string
  readonly architecture: "arm64" | "x64"
}) =>
  Effect.gen(function* () {
    const { manifest } = yield* fetchManifest(input.packFeed)
    const files = manifest.architectures[input.architecture]?.files ?? []
    const digestOf = (found: BundleFile | undefined, part: string) =>
      found === undefined
        ? Effect.fail(
            new Error(
              `The release server lists no Firecracker ${part} for ${input.architecture}.`,
            ),
          )
        : Effect.succeed(found.sha256)
    return {
      broker: yield* digestOf(
        files.find((file) => file.role === "broker"),
        "broker",
      ),
      worker: yield* digestOf(
        files.find((file) => file.role === "worker"),
        "worker",
      ),
      network:
        files.find((file) => file.role === "network")?.sha256 ??
        FIRECRACKER_PART_ABSENT,
      imageManifest: yield* digestOf(
        files.find(
          (file) => file.role === "image" && file.name === "manifest.json",
        ),
        "image manifest",
      ),
    } satisfies FirecrackerShippedParts
  })

export const fetchFirecrackerReleaseServerBundle = (input: {
  readonly packFeed: string
  readonly output: string
  readonly architecture: "arm64" | "x64"
  readonly heldReleases: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(input.output)
    const { manifestUrl, manifest } = yield* fetchManifest(input.packFeed)
    if (manifest.brokerProtocol !== FIRECRACKER_BROKER_PROTOCOL)
      return yield* Effect.fail(
        new Error(
          `The release server's Firecracker broker speaks ${manifest.brokerProtocol}, and this plugin speaks ${FIRECRACKER_BROKER_PROTOCOL}; update Outer or the release server so they match.`,
        ),
      )
    const files = manifest.architectures[input.architecture]?.files ?? []
    const rootfs = files.find((file) => file.role === "rootfs")
    if (rootfs === undefined)
      return yield* Effect.fail(
        new Error(
          `The release server has no Firecracker guest image for ${input.architecture}.`,
        ),
      )
    const image = path.join(root, "image")
    yield* fs.makeDirectory(image, { recursive: true })
    const placed = new Map<string, string>()
    const tally = { reused: 0, downloaded: 0, downloadedBytes: 0 }
    const heldAt = (wanted: HeldFileWanted, ownPaths: ReadonlyArray<string>) =>
      [
        ...Option.toArray(Option.fromUndefinedOr(placed.get(wanted.sha256))),
        ...input.heldReleases.flatMap((release) => [
          path.join(release, "artifacts", hexOf(wanted.sha256), wanted.name),
          ...ownPaths.map((own) => path.join(release, own)),
        ]),
      ].filter((candidate) => candidate !== wanted.target)
    const reuse = (wanted: HeldFileWanted, ownPaths: ReadonlyArray<string>) =>
      copyHeldFile(heldAt(wanted, ownPaths), wanted).pipe(
        Effect.tap((copied) =>
          Effect.sync(() => {
            if (!copied) return
            tally.reused += 1
            placed.set(wanted.sha256, wanted.target)
          }),
        ),
      )
    const fetchFile = (file: BundleFile, target: string) =>
      reachableAddress(new URL(file.path, manifestUrl)).pipe(
        Effect.flatMap((address) => download(address, file, target)),
        Effect.tap(() =>
          Effect.sync(() => {
            tally.downloaded += 1
            tally.downloadedBytes += file.bytes
            placed.set(file.sha256, target)
          }),
        ),
      )
    for (const file of files.filter((entry) => entry.role !== "rootfs")) {
      const target =
        file.role === "image"
          ? path.join(image, file.name)
          : path.join(root, file.name)
      const wanted = {
        sha256: file.sha256,
        bytes: file.bytes,
        name: file.name,
        target,
      }
      if (!(yield* reuse(wanted, releasePathsOf(file)))) {
        yield* fetchFile(file, target)
        continue
      }
      if (executableRoles.has(file.role)) yield* fs.chmod(target, 0o755)
    }
    const listedImage = yield* readManagedGuestInputText(
      path.join(image, "manifest.json"),
    ).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(ManagedGuestImageManifestSchema),
          { onExcessProperty: "error" },
        ),
      ),
      Effect.option,
    )
    const rootfsHeld = Option.isSome(listedImage)
      ? yield* reuse(
          {
            sha256: listedImage.value.rootfs.sha256,
            bytes: listedImage.value.rootfs.bytes,
            name: listedImage.value.rootfs.fileName,
            target: path.join(image, listedImage.value.rootfs.fileName),
          },
          [],
        )
      : false
    if (!rootfsHeld) yield* fetchFile(rootfs, path.join(image, rootfs.name))
    const fetched = {
      files: files.length,
      reused: tally.reused,
      downloaded: tally.downloaded,
      downloadedBytes: tally.downloadedBytes,
    }
    yield* Effect.sync(() =>
      process.stdout.write(`${JSON.stringify({ fetched })}\n`),
    )
    if (!rootfsHeld) {
      const unpacked = spawnBunProcessSync({
        cmd: ["gzip", "-d", "-f", path.join(image, rootfs.name)],
        env: Effect.runSync(
          makeExplicitProcessEnvironment({
            purpose: "the Firecracker release server",
            environment: process.env,
          }),
        ),
      })
      if (unpacked.exitCode !== 0)
        return yield* Effect.fail(
          new Error("The guest rootfs could not be unpacked."),
        )
    }
    const upstream = files.find((file) => file.role === "firecracker-release")
    const firecrackerRelease = path.join(
      root,
      `release-${FIRECRACKER_UPSTREAM_RELEASE}-${firecrackerUpstreamArchitecture(input.architecture)}`,
    )
    if (upstream !== undefined) {
      const extracted = spawnBunProcessSync({
        cmd: ["tar", "-xzf", path.join(root, upstream.name), "-C", root],
        env: Effect.runSync(
          makeExplicitProcessEnvironment({
            purpose: "the Firecracker release server",
            environment: process.env,
          }),
        ),
      })
      if (extracted.exitCode !== 0)
        return yield* Effect.fail(
          new Error("The Firecracker release could not be unpacked."),
        )
    }
    const verified = yield* loadFirecrackerManagedImage(image)
    return {
      architecture: input.architecture,
      pluginVersion: manifest.pluginVersion,
      brokerProtocol: manifest.brokerProtocol,
      image,
      broker: path.join(root, "privileged-broker"),
      worker: path.join(root, "privileged-worker"),
      network: Option.getOrUndefined(
        Option.map(
          Option.fromUndefinedOr(files.find((file) => file.role === "network")),
          (file) => path.join(root, file.name),
        ),
      ),
      firecrackerRelease: upstream === undefined ? null : firecrackerRelease,
      firecrackerReleaseArchive:
        upstream === undefined ? null : path.join(root, upstream.name),
      fetched,
      rootfsSha256: verified.rootfs.sha256,
      kernelSha256: verified.kernel.sha256,
    }
  })

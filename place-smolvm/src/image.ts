import { Effect, FileSystem, Stream } from "effect"
import { ociBlobPath, pullOciImage } from "@outermachines/visor/image/oci"
import {
  encodeTarHeader,
  tarEnd,
  tarPaddingBytes,
} from "@outermachines/visor/image/tar"
import { unavailable } from "#smolvm/identity"
import { image } from "#smolvm/report"

const archiveName = (digest: string) => digest.replace(":", "-")

const entry = (path: string, size: number) =>
  encodeTarHeader({
    kind: "file",
    path,
    size,
    mode: 0o600,
    uid: 0,
    gid: 0,
    mtime: 0,
    linkTarget: "",
    xattrs: [],
  })

export const prepareImage = (
  cacheRoot: string,
  archive: string,
  architecture: "x64" | "arm64",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { configDigest, layers } = yield* pullOciImage({
      cacheRoot,
      reference: image,
      architecture,
    })
    const config = yield* ociBlobPath(cacheRoot, configDigest)
    const manifest = new TextEncoder().encode(
      JSON.stringify([
        {
          Config: archiveName(configDigest),
          Layers: layers.map((layer) => archiveName(layer.digest)),
          RepoTags: [],
        },
      ]),
    )
    const file = yield* fs.open(archive, { flag: "w", mode: 0o600 })
    yield* file.writeAll(entry("manifest.json", manifest.length))
    yield* file.writeAll(manifest)
    yield* file.writeAll(new Uint8Array(tarPaddingBytes(manifest.length)))
    const blobs = new Map([[configDigest, config]])
    for (const layer of layers) blobs.set(layer.digest, layer.path)
    for (const [digest, path] of blobs) {
      const size = Number((yield* fs.stat(path)).size)
      yield* file.writeAll(entry(archiveName(digest), size))
      yield* fs
        .stream(path)
        .pipe(Stream.runForEach((bytes) => file.writeAll(bytes)))
      yield* file.writeAll(new Uint8Array(tarPaddingBytes(size)))
    }
    yield* file.writeAll(tarEnd())
  }).pipe(
    Effect.scoped,
    Effect.timeout("120 seconds"),
    Effect.mapError((cause) =>
      unavailable(`Cannot prepare the SmolVM image. ${cause.message}`, cause),
    ),
  )

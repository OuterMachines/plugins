import { digestFile } from "@outermachines/visor/apple/digest"
import { APPLE_MACOS_PROVIDER_ID } from "@outer/plugin-place-apple-virtualization/shared/driver"
import { APPLE_NETWORK_CARD_PROGRAM } from "@outermachines/visor/apple/network-card"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_MACOS_RUNTIME_PACK_VERSION,
  APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
} from "@outer/plugin-place-apple-virtualization/shared/runtime-pack"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"

export const APPLE_MACOS_TOOLS_PACK_ID =
  "outer.apple-virtualization.macos-tools"
export const APPLE_MACOS_BUILDER_FILE = "visor-macos-template-builder"
export const APPLE_MACOS_BROKER_FILE = "visor-apple-helper"
const APPLE_MACOS_BUILDER_ENTRYPOINT = "build-macos-template"

const TOOL_FILES = [
  APPLE_MACOS_BROKER_FILE,
  APPLE_MACOS_BUILDER_FILE,
  APPLE_NETWORK_CARD_PROGRAM,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
] as const

export const APPLE_MACOS_TOOLS_ARCHIVE_REPORT = "runtime-pack-release.json"

export const appleMacosToolsRequirement = {
  packId: APPLE_MACOS_TOOLS_PACK_ID,
  versionRange: APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
  entrypoint: APPLE_MACOS_BUILDER_ENTRYPOINT,
}

export type AppleMacosToolsSource =
  | {
      readonly kind: "https-archive"
      readonly url: string
      readonly mediaType: "application/gzip"
      readonly bytes: number
      readonly sha256: string
      readonly immutability: {
        readonly kind: "version"
        readonly value: string
      }
    }
  | { readonly kind: "local-directory"; readonly path: string }

export const appleMacosToolsFiles = (toolsRoot: string) =>
  Effect.gen(function* () {
    const path = yield* Path
    return yield* Effect.forEach(TOOL_FILES, (name) =>
      digestFile({ path: path.join(toolsRoot, name) }).pipe(
        Effect.map((file) => ({
          path: name,
          sha256: file.digest,
          bytes: file.bytes,
          executable: true,
        })),
      ),
    )
  })

export const appleMacosToolsProvision = (input: {
  readonly files: Effect.Success<ReturnType<typeof appleMacosToolsFiles>>
  readonly source: AppleMacosToolsSource
}) =>
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: APPLE_MACOS_TOOLS_PACK_ID,
    version: APPLE_MACOS_RUNTIME_PACK_VERSION,
    provider: { providerId: APPLE_MACOS_PROVIDER_ID },
    managedTargets: [
      {
        target: {
          platform: "darwin",
          architecture: "arm64",
          compatibilityTier: "native",
        },
        source: input.source,
        files: input.files,
        entrypoints: [
          {
            name: APPLE_MACOS_BUILDER_ENTRYPOINT,
            path: APPLE_MACOS_BUILDER_FILE,
            kind: "executable",
          },
        ],
        totalBytes: input.files.reduce((total, file) => total + file.bytes, 0),
      },
    ],
    ambientWitnesses: [],
    manualRemediation: null,
    dependencies: [],
    revoked: false,
  })

export const writeAppleMacosToolsLocalProvision = (input: {
  readonly toolsRoot: string
  readonly provisionPath: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const provision = yield* appleMacosToolsProvision({
      files: yield* appleMacosToolsFiles(input.toolsRoot),
      source: { kind: "local-directory", path: input.toolsRoot },
    })
    yield* fs.makeDirectory(path.dirname(input.provisionPath), {
      recursive: true,
    })
    yield* fs.writeFileString(
      input.provisionPath,
      `${JSON.stringify(provision, null, 2)}\n`,
    )
    return provision
  })

export type AppleMacosToolInputs = {
  readonly brokerPath: string
  readonly builderPath: string
  readonly networkPath: string
  readonly installerPath: string
}

export const stageAppleMacosTools = (
  input: AppleMacosToolInputs & { readonly toolsRoot: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    yield* fs.makeDirectory(input.toolsRoot, { recursive: true })
    for (const [source, name] of [
      [input.brokerPath, APPLE_MACOS_BROKER_FILE],
      [input.builderPath, APPLE_MACOS_BUILDER_FILE],
      [input.networkPath, APPLE_NETWORK_CARD_PROGRAM],
      [input.installerPath, APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT],
    ] as const) {
      yield* fs.copyFile(source, path.join(input.toolsRoot, name))
      yield* fs.chmod(path.join(input.toolsRoot, name), 0o755)
    }
  })

export const buildAppleMacosToolsArchive = (
  input: AppleMacosToolInputs & {
    readonly outputRoot: string
    readonly sourceUrl: string
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const stage = path.join(input.outputRoot, "stage")
    yield* fs.remove(stage, { recursive: true, force: true })
    yield* stageAppleMacosTools({ ...input, toolsRoot: stage })
    const files = yield* appleMacosToolsFiles(stage)
    const archivePath = path.join(
      input.outputRoot,
      `outer-apple-macos-tools-${APPLE_MACOS_RUNTIME_PACK_VERSION}-darwin-arm64.tar.gz`,
    )
    const environmentProjection =
      yield* makeRuntimeExecutableEnvironmentProjection({
        projectionClass: "confinement_provider_host",
        launchDeclaration: {},
      })
    const exitCode = yield* Effect.scoped(
      spawnProjectedCommand(
        makeProjectedCommand(
          "/usr/bin/tar",
          [
            "--no-mac-metadata",
            "--no-xattrs",
            "--owner=0",
            "--group=0",
            "--numeric-owner",
            "-czf",
            archivePath,
            "-C",
            stage,
            ...TOOL_FILES,
          ],
          {
            environmentProjection,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
          },
        ),
      ).pipe(Effect.flatMap((child) => child.exitCode)),
    )
    if (Number(exitCode) !== 0)
      return yield* Effect.fail(
        new Error("The macOS setup tools could not be archived."),
      )
    const archive = yield* digestFile({ path: archivePath })
    const provision = yield* appleMacosToolsProvision({
      files,
      source: {
        kind: "https-archive",
        url: input.sourceUrl,
        mediaType: "application/gzip",
        bytes: archive.bytes,
        sha256: archive.digest,
        immutability: {
          kind: "version",
          value: APPLE_MACOS_RUNTIME_PACK_VERSION,
        },
      },
    })
    const report = {
      archivePath,
      archiveSha256: archive.digest,
      provision,
    }
    yield* fs.writeFileString(
      path.join(input.outputRoot, APPLE_MACOS_TOOLS_ARCHIVE_REPORT),
      `${JSON.stringify(report, null, 2)}\n`,
    )
    return report
  })

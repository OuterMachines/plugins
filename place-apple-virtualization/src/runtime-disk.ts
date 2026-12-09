import { type PlaceError, placeErrorFromVisor } from "@outer/services/place"
import type { RuntimeExecutableResolvedTargetArtifact } from "@outer/services/runtime-executable"
import { Effect } from "effect"
import {
  type AppleAttachedDisk,
  type AppleAttachedDiskGuest,
  type AppleAttachedDiskTree,
  makeAppleAttachedDisks,
} from "@outermachines/visor/apple/attached-disk"
import { digestText } from "@outermachines/visor/apple/digest"
import { VISOR_AGENT_DISK_LABEL } from "@outermachines/visor/disk/read-only-disk"
import { streamingHashLayer } from "@outermachines/visor/shared/streaming-hash"
import { APPLE_MACOS_OUTER_GUEST_NAMES } from "#apple-virtualization/template-labels"
import {
  APPLE_MACOS_DESKTOP_COMMAND_PATH,
  appleMacosDesktopCommandScript,
} from "#apple-virtualization/macos-desktop-command"
import {
  APPLE_MACOS_NOHUP_COMMAND_PATH,
  appleMacosNohupCommandScript,
} from "#apple-virtualization/macos-nohup-command"

const RUNTIME_DISK_KEY_SCHEMA_VERSIONS = {
  linux: "outer.apple-virtualization.attached-disk.v2",
  macos: "outer.apple-virtualization.attached-disk.macos.v1",
} as const

const EXEC_SERVER_PATHS = {
  linux: "agent/visor-agent",
  macos: APPLE_MACOS_OUTER_GUEST_NAMES.attachedAgentPath,
} as const

export type AppleRuntimeDisk = AppleAttachedDisk & {
  readonly runtimeDigest: string
  readonly execServerDigest: string
}

const runtimeDiskTree = (
  artifact: RuntimeExecutableResolvedTargetArtifact,
  guest: AppleAttachedDiskGuest,
) =>
  Effect.gen(function* () {
    const runtimeDigest = artifact.manifest.identity.sha256
    const execServerDigest = artifact.execServer.sha256
    const desktopCommand =
      guest === "macos"
        ? {
            desktopCommand: yield* digestText(appleMacosDesktopCommandScript),
            nohupCommand: yield* digestText(appleMacosNohupCommandScript),
          }
        : {}
    const key = (yield* digestText(
      JSON.stringify({
        schemaVersion: RUNTIME_DISK_KEY_SCHEMA_VERSIONS[guest],
        runtime: runtimeDigest,
        execServer: execServerDigest,
        ...desktopCommand,
      }),
    )).replace(/^sha256:/u, "")
    const tree: AppleAttachedDiskTree = {
      key,
      entries: [
        {
          kind: "file",
          path: EXEC_SERVER_PATHS[guest],
          mode: 0o755,
          source: artifact.execServer.executablePath,
          digest: execServerDigest,
          byteLength: artifact.execServer.byteCount,
        },
        {
          kind: "file",
          path: `runtime/${runtimeDigest.replace(/^sha256:/u, "")}`,
          mode: 0o755,
          source: artifact.executablePath,
          digest: runtimeDigest,
          byteLength: artifact.manifest.byteCount,
        },
        ...(guest === "macos"
          ? [
              {
                kind: "text" as const,
                path: APPLE_MACOS_DESKTOP_COMMAND_PATH,
                mode: 0o755,
                text: appleMacosDesktopCommandScript,
              },
              {
                kind: "text" as const,
                path: APPLE_MACOS_NOHUP_COMMAND_PATH,
                mode: 0o755,
                text: appleMacosNohupCommandScript,
              },
            ]
          : []),
      ],
      annotations: { runtimeDigest, execServerDigest },
      macosVolumeName: APPLE_MACOS_OUTER_GUEST_NAMES.attachedVolumeName,
    }
    return tree
  })

export const makeAppleRuntimeDisks = Effect.gen(function* () {
  const disks = yield* makeAppleAttachedDisks.pipe(
    Effect.provide(streamingHashLayer),
  )
  const forHost = (input: {
    readonly privateStateRoot: string
    readonly artifact: RuntimeExecutableResolvedTargetArtifact
    readonly guest: AppleAttachedDiskGuest
  }): Effect.Effect<AppleRuntimeDisk, PlaceError> =>
    runtimeDiskTree(input.artifact, input.guest).pipe(
      Effect.flatMap((tree) =>
        disks.forHost({
          privateStateRoot: input.privateStateRoot,
          tree: { ...tree, linuxLabel: VISOR_AGENT_DISK_LABEL },
          guest: input.guest,
        }),
      ),
      Effect.mapError(placeErrorFromVisor),
      Effect.map((disk) => ({
        ...disk,
        runtimeDigest:
          disk.annotations["runtimeDigest"] ??
          input.artifact.manifest.identity.sha256,
        execServerDigest:
          disk.annotations["execServerDigest"] ??
          input.artifact.execServer.sha256,
      })),
    )
  return { forHost }
})

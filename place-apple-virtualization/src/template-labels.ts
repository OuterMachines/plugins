import { Effect, Layer, Result, Schema } from "effect"
import { Path } from "effect/Path"
import { EXEC_EGRESS_CAPABILITY } from "@outermachines/visor/agent/egress"
import {
  EXEC_PROCESS_DEADLINE_CAPABILITY,
  EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY,
} from "@outermachines/visor/agent/process"
import { EXEC_SCRIPT_CAPABILITY } from "@outermachines/visor/agent/script"
import { EXEC_FENCE_PROTOCOL_VERSION } from "@outermachines/visor/agent/protocol"
import { AppleVirtualizationSha256DigestSchema } from "@outermachines/visor/apple/digest"
import {
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
} from "@outermachines/visor/apple/guest-profiles"
import type { AppleMacosTemplateGuestNames } from "@outermachines/visor/apple/macos-template/guest-names"
import type { AppleVirtualizationNames } from "@outermachines/visor/apple/protocol"
import {
  type AppleVirtualizationTemplateLabels,
  type AppleVirtualizationTemplateLabelsCheck,
  appleVirtualizationTemplateRemembering,
} from "@outermachines/visor/apple/template"
import { appleVirtualizationDataRoot } from "#apple-virtualization/data-root"
import {
  APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
  AppleVirtualizationGuestRuntimePacksSchema,
} from "#apple-virtualization/guest-runtime-packs"

export const APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY =
  "outer.macos-guest-desktop.v1" as const

export const APPLE_MACOS_ATTACHED_EXEC_SERVER =
  "outer.attached-exec-server.v1" as const

export const APPLE_LINUX_ATTACHED_EXEC_SERVER =
  "outer.attached-exec-server.v2" as const

export const appleTemplateHasAttachedExecServer = (labels: {
  readonly attachedExecServer?: string | undefined
}) =>
  labels.attachedExecServer === APPLE_MACOS_ATTACHED_EXEC_SERVER ||
  labels.attachedExecServer === APPLE_LINUX_ATTACHED_EXEC_SERVER

export const APPLE_OUTER_NAMES: AppleVirtualizationNames = {
  kernelArgumentPrefix: "outer",
  folderShareTag: "outer-folders",
  bootShareTag: "outer-boot",
  macAddressLabel: "outer.apple-virtualization.mac",
  grownDiskLabel: "outer.apple-virtualization.grown-disk.v1",
  diskGuardPrefix: "outer-disk-guard:",
  refusalHeader: "X-Outer-Broker-Refusal",
  refusalSubject: "the egress broker",
}

export const APPLE_OUTER_GENERIC_PLATFORM_LABEL =
  "outer.apple-virtualization.generic-platform"

export const APPLE_MACOS_OUTER_GUEST_NAMES: AppleMacosTemplateGuestNames = {
  kernelArgumentPrefix: APPLE_OUTER_NAMES.kernelArgumentPrefix,
  bootShareTag: APPLE_OUTER_NAMES.bootShareTag,
  programFolder: "/usr/local/libexec/outer",
  stateFolder: "/private/var/lib/outer",
  attachedRoot: "/usr/local/lib/outer/attached",
  attachedVolumeName: "OuterAttached",
  attachedAgentPath: "exec-server/outer-exec-server",
  ownedMarker: "/private/var/db/.outer-guest-owned",
  agentLabel: "ai.outer.exec-server",
  agentLog: "/private/var/log/outer-exec-server.log",
  desktopRunnerName: "outer-desktop-runner",
  attachedDiskMissingMessage:
    "outer: this VM has no read-only Outer disk, so its exec server cannot start",
}

const AppleTemplateExecServerSchema = Schema.Struct({
  artifactDigest: AppleVirtualizationSha256DigestSchema,
  protocolVersion: Schema.Literal(EXEC_FENCE_PROTOCOL_VERSION),
  port: Schema.Literal(APPLE_VIRTUALIZATION_EXEC_SERVER_PORT),
  contextId: Schema.Literal(APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID),
})

export const AppleTemplateLabelsSchema = Schema.Struct({
  execServer: Schema.optional(AppleTemplateExecServerSchema),
  attachedExecServer: Schema.optional(
    Schema.Literals([
      APPLE_MACOS_ATTACHED_EXEC_SERVER,
      APPLE_LINUX_ATTACHED_EXEC_SERVER,
    ]),
  ),
  guestRuntimePacks: Schema.optional(
    AppleVirtualizationGuestRuntimePacksSchema,
  ),
  execPackCache: Schema.optional(
    Schema.Literal(APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL),
  ),
  execScripts: Schema.optional(Schema.Literal(EXEC_SCRIPT_CAPABILITY)),
  execEgress: Schema.optional(Schema.Literal(EXEC_EGRESS_CAPABILITY)),
  execProcessDeadline: Schema.optional(
    Schema.Literal(EXEC_PROCESS_DEADLINE_CAPABILITY),
  ),
  execProcessInstallChunk: Schema.optional(
    Schema.Literal(EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY),
  ),
  guestDesktop: Schema.optional(
    Schema.Literal(APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY),
  ),
})

export type AppleTemplateLabels = Schema.Schema.Type<
  typeof AppleTemplateLabelsSchema
>

const decodeLabels = Schema.decodeUnknownResult(AppleTemplateLabelsSchema, {
  onExcessProperty: "error",
})

const encodeLabels = Schema.encodeSync(AppleTemplateLabelsSchema)

export const appleTemplateLabelsRecord = (
  labels: AppleTemplateLabels,
): AppleVirtualizationTemplateLabels => encodeLabels(labels)

const labelsAreConsistent = (
  platform: "linux" | "macos",
  labels: AppleTemplateLabels,
) => {
  if (labels.execServer !== undefined) return false
  if (platform === "macos")
    return (
      labels.attachedExecServer === APPLE_MACOS_ATTACHED_EXEC_SERVER &&
      labels.guestRuntimePacks === undefined &&
      labels.execPackCache === undefined
    )
  if (labels.attachedExecServer !== APPLE_LINUX_ATTACHED_EXEC_SERVER)
    return false
  if (labels.guestDesktop !== undefined) return false
  return !(
    labels.execPackCache !== undefined && labels.guestRuntimePacks === undefined
  )
}

export const checkAppleTemplateLabels: AppleVirtualizationTemplateLabelsCheck =
  (input) => {
    const decoded = decodeLabels(input.labels)
    if (Result.isFailure(decoded))
      return "The Apple Virtualization template's Outer labels failed strict decoding."
    return labelsAreConsistent(input.platform, decoded.success)
      ? undefined
      : "The Apple Virtualization template's Outer labels must match the guest platform."
  }

export const appleTemplateLabels = (manifest: {
  readonly labels?: AppleVirtualizationTemplateLabels | undefined
}): AppleTemplateLabels =>
  Result.getOrElse(decodeLabels(manifest.labels ?? {}), () => ({}))

export const appleVirtualizationTemplateLive = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path
    const memo = yield* appleVirtualizationDataRoot
    return appleVirtualizationTemplateRemembering(
      memo.configured
        ? path.join(
            memo.dataRoot,
            "apple-virtualization",
            "template-digests.json",
          )
        : undefined,
      checkAppleTemplateLabels,
      APPLE_OUTER_GENERIC_PLATFORM_LABEL,
    )
  }),
)

import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Clock, Effect, Option, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { appleVirtualizationMacosIdentity } from "@outer/plugin-place-apple-virtualization/shared/driver"
import { digestFile, digestJson } from "@outermachines/visor/apple/digest"
import { observeAppleVirtualizationHelper } from "@outermachines/visor/apple/helper-observation"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
  APPLE_MACOS_RELEASE_REFRESHABLE_RANGE,
  APPLE_MACOS_RUNTIME_PACK_VERSION,
  AppleVirtualizationRuntimePackReleaseSchema,
  APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION,
} from "@outer/plugin-place-apple-virtualization/shared/runtime-pack"
import { APPLE_NETWORK_CARD_PROGRAM } from "@outermachines/visor/apple/network-card"
import { runtimePackVersionSatisfies } from "@outer/services/runtime-executable"
import {
  appleVirtualizationRuntimePackProvision,
  writeAppleVirtualizationLocalProvision,
} from "@outer/plugin-place-apple-virtualization/shared/runtime-pack-release"
import {
  type AppleVirtualizationTemplateDraft,
  AppleVirtualizationTemplateService,
  describeTemplateArtifact,
  VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION,
} from "@outermachines/visor/apple/template"
import {
  APPLE_MACOS_ATTACHED_EXEC_SERVER,
  APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY,
  appleTemplateLabelsRecord,
} from "@outer/plugin-place-apple-virtualization/shared/template-labels"
import { VIRTUALIZATION_HELPER_ATTESTATION_POLICY_SCHEMA_VERSION } from "@outermachines/visor/apple/helper-attestation"
import { VIRTUALIZATION_TEMPLATE_BASE_SCHEMA_VERSION } from "@outermachines/visor/apple/linux-template/build"

const APPLE_MACOS_BASE_DISK_FILE = "base.img"
const APPLE_MACOS_AUXILIARY_STORAGE_FILE = "aux.img"
const APPLE_MACOS_HARDWARE_MODEL_FILE = "hardware-model.bin"
export const APPLE_MACOS_TEMPLATE_DISK_BYTES = 68_719_476_736
const APPLE_MACOS_TEMPLATE_ID_PREFIX =
  "outer.apple-virtualization.macos-aarch64"
const APPLE_MACOS_HELPER_FILE = "visor-apple-helper"

export function sealAppleMacosTemplate(input: {
  readonly templateRoot: string
  readonly restoreImageBuild: string
}) {
  return Effect.gen(function* () {
    const templates = yield* AppleVirtualizationTemplateService
    const describe = (fileName: string) =>
      describeTemplateArtifact({ templateRoot: input.templateRoot, fileName })
    const sealedAtEpochMs = yield* Clock.currentTimeMillis
    const baseDisk = yield* describe(APPLE_MACOS_BASE_DISK_FILE)
    const auxiliaryStorage = yield* describe(APPLE_MACOS_AUXILIARY_STORAGE_FILE)
    const hardwareModel = yield* describe(APPLE_MACOS_HARDWARE_MODEL_FILE)
    return yield* templates.seal({
      templateRoot: input.templateRoot,
      draft: {
        schemaVersion: VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION,
        templateId: `${APPLE_MACOS_TEMPLATE_ID_PREFIX}.${input.restoreImageBuild}.${String(sealedAtEpochMs)}`,
        guest: { platform: "macos", architecture: "aarch64" },
        artifacts: { baseDisk, auxiliaryStorage, hardwareModel },
        baseFingerprint: yield* digestJson({
          schemaVersion: VIRTUALIZATION_TEMPLATE_BASE_SCHEMA_VERSION,
          baseDisk: baseDisk.sha256Digest,
          auxiliaryStorage: auxiliaryStorage.sha256Digest,
          hardwareModel: hardwareModel.sha256Digest,
        }),
        labels: appleTemplateLabelsRecord({
          attachedExecServer: APPLE_MACOS_ATTACHED_EXEC_SERVER,
          guestDesktop: APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY,
        }),
        sealedAtEpochMs,
      } satisfies AppleVirtualizationTemplateDraft,
    })
  })
}

const cloneFile = (source: string, target: string) =>
  Effect.gen(function* () {
    const environmentProjection =
      yield* makeRuntimeExecutableEnvironmentProjection({
        projectionClass: "confinement_provider_host",
        launchDeclaration: {},
      })
    const exitCode = yield* Effect.scoped(
      spawnProjectedCommand(
        makeProjectedCommand("/bin/cp", ["-c", source, target], {
          environmentProjection,
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      ).pipe(Effect.flatMap((child) => child.exitCode)),
    )
    if (Number(exitCode) !== 0)
      yield* Effect.fail(new Error(`${source} could not be cloned.`))
  })

const APPLE_MACOS_RELEASE_PROGRAMS = [
  APPLE_MACOS_HELPER_FILE,
  APPLE_NETWORK_CARD_PROGRAM,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
] as const

type AppleMacosReleaseTools = {
  readonly helperPath: string
  readonly networkPath: string
  readonly installerPath: string
}

const placeAppleMacosReleasePrograms = (
  input: AppleMacosReleaseTools & {
    readonly releaseRoot: string
    readonly templateSealFingerprint: string
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    for (const [source, name] of [
      [input.helperPath, APPLE_MACOS_HELPER_FILE],
      [input.networkPath, APPLE_NETWORK_CARD_PROGRAM],
      [input.installerPath, APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT],
    ] as const) {
      const target = path.join(input.releaseRoot, name)
      yield* fs.remove(target, { force: true })
      yield* cloneFile(source, target)
      yield* fs.chmod(target, 0o755)
    }
    const observed = yield* observeAppleVirtualizationHelper({
      helperPath: path.join(input.releaseRoot, APPLE_MACOS_HELPER_FILE),
    })
    const release = yield* Schema.decodeUnknownEffect(
      AppleVirtualizationRuntimePackReleaseSchema,
    )({
      schemaVersion: APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION,
      version: APPLE_MACOS_RUNTIME_PACK_VERSION,
      helperFileName: APPLE_MACOS_HELPER_FILE,
      templateDirectory: "macos",
      templateSealFingerprint: input.templateSealFingerprint,
      helperAttestationPolicy: {
        schemaVersion: VIRTUALIZATION_HELPER_ATTESTATION_POLICY_SCHEMA_VERSION,
        protocolVersion: observed.protocolVersion,
        expectedHelperArtifactDigest: observed.helperArtifactDigest,
        maximumObservationAgeMs: 60_000,
        maximumFutureSkewMs: 5_000,
      },
    })
    yield* fs.writeFileString(
      path.join(input.releaseRoot, APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST),
      `${JSON.stringify(release)}\n`,
    )
    return yield* Effect.forEach(
      [
        ...APPLE_MACOS_RELEASE_PROGRAMS,
        APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
      ],
      (relativePath) =>
        digestFile({ path: path.join(input.releaseRoot, relativePath) }).pipe(
          Effect.map((file) => ({
            path: relativePath,
            sha256: file.digest,
            bytes: file.bytes,
            executable:
              relativePath !== APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
          })),
        ),
    )
  })

const writeAppleMacosReleaseProvision = (input: {
  readonly releaseRoot: string
  readonly provisionPath: string
  readonly files: ReadonlyArray<{
    readonly path: string
    readonly sha256: string
    readonly bytes: number
    readonly executable: boolean
  }>
}) =>
  Effect.gen(function* () {
    const provision = yield* appleVirtualizationRuntimePackProvision({
      identity: appleVirtualizationMacosIdentity,
      version: APPLE_MACOS_RUNTIME_PACK_VERSION,
      files: input.files.toSorted((left, right) =>
        left.path.localeCompare(right.path),
      ),
      source: { kind: "local-directory", path: input.releaseRoot },
    })
    yield* writeAppleVirtualizationLocalProvision({
      provisionPath: input.provisionPath,
      provision,
    })
  })

export function installAppleMacosLocalRelease(
  input: AppleMacosReleaseTools & {
    readonly templateRoot: string
    readonly releaseRoot: string
    readonly provisionPath: string
  },
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const templates = yield* AppleVirtualizationTemplateService
    const template = yield* templates.load(input.templateRoot)
    if (template.manifest.guest.platform !== "macos")
      return yield* Effect.fail(
        new Error("A macOS release needs a sealed macOS guest template."),
      )
    const macosRoot = path.join(input.releaseRoot, "macos")
    yield* fs.makeDirectory(macosRoot, { recursive: true })
    const templateFiles = [
      "template.json",
      ...Object.values(template.manifest.artifacts).flatMap((artifact) =>
        artifact ? [artifact.fileName] : [],
      ),
    ]
    for (const name of templateFiles)
      yield* cloneFile(
        path.join(input.templateRoot, name),
        path.join(macosRoot, name),
      )
    const programs = yield* placeAppleMacosReleasePrograms({
      ...input,
      templateSealFingerprint: template.manifest.sealFingerprint,
    })
    const templateEntries = yield* Effect.forEach(templateFiles, (name) =>
      digestFile({ path: path.join(macosRoot, name) }).pipe(
        Effect.map((file) => ({
          path: `macos/${name}`,
          sha256: file.digest,
          bytes: file.bytes,
          executable: false,
        })),
      ),
    )
    const files = [...programs, ...templateEntries]
    yield* writeAppleMacosReleaseProvision({ ...input, files })
    return { sealFingerprint: template.manifest.sealFingerprint, files }
  })
}

const HeldMacosReleaseSchema = Schema.Struct({
  version: Schema.String,
  templateSealFingerprint: Schema.String,
})

const HeldMacosProvisionSchema = Schema.Struct({
  managedTargets: Schema.Array(
    Schema.Struct({
      files: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          sha256: Schema.String,
          bytes: Schema.Number,
        }),
      ),
    }),
  ),
})

export function refreshAppleMacosLocalRelease(
  input: AppleMacosReleaseTools & {
    readonly releaseRoot: string
    readonly provisionPath: string
  },
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const held = yield* fs
      .readFileString(
        path.join(
          input.releaseRoot,
          APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
        ),
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(HeldMacosReleaseSchema),
          ),
        ),
        Effect.option,
      )
    if (
      Option.isNone(held) ||
      !runtimePackVersionSatisfies(
        held.value.version,
        APPLE_MACOS_RELEASE_REFRESHABLE_RANGE,
      )
    )
      return false
    const provision = yield* fs
      .readFileString(input.provisionPath)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(HeldMacosProvisionSchema),
          ),
        ),
        Effect.option,
      )
    const templateEntries = Option.match(provision, {
      onNone: () => [],
      onSome: ({ managedTargets }) =>
        managedTargets.flatMap(({ files }) =>
          files.flatMap((file) =>
            file.path.startsWith("macos/")
              ? [{ ...file, executable: false }]
              : [],
          ),
        ),
    })
    if (
      !templateEntries.some(
        ({ path: entry }) => entry === "macos/template.json",
      )
    )
      return false
    const programs = yield* placeAppleMacosReleasePrograms({
      ...input,
      templateSealFingerprint: held.value.templateSealFingerprint,
    })
    yield* writeAppleMacosReleaseProvision({
      ...input,
      files: [...programs, ...templateEntries],
    })
    return true
  })
}

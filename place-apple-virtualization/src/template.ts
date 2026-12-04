import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import {
  EXEC_EGRESS_CAPABILITY,
  EXEC_PROCESS_DEADLINE_CAPABILITY,
  EXEC_PROCESS_INSTALL_CHUNK_CAPABILITY,
  EXEC_SCRIPT_CAPABILITY,
} from "@outer/exec-server"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { appleVirtualizationDataRoot } from "#apple-virtualization/data-root"
import {
  type AppleVirtualizationSha256Digest,
  AppleVirtualizationSha256DigestSchema,
  canonicalJson,
  digestFile,
  appleGrownDiskDigest,
  digestText,
  makeAppleVirtualizationRememberedDigests,
} from "#apple-virtualization/digest"
import {
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
  APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID,
  AppleVirtualizationGuestPlatformSchema,
  type AppleVirtualizationGuestProfileDescriptor,
  appleVirtualizationGuestProfile,
  linuxGuestPlatformArtifactDigests,
  type AppleVirtualizationPlatformArtifactDigests,
} from "#apple-virtualization/guest-profiles"
import type { AppleVirtualizationGuestProfile } from "#apple-virtualization/helper-protocol"
import {
  APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
  AppleVirtualizationGuestRuntimePacksSchema,
} from "#apple-virtualization/guest-runtime-packs"
import { EXEC_FENCE_PROTOCOL_VERSION } from "@outer/place-kernel/exec-server-host-protocol"
import * as Crypto from "@outer/utils/crypto"

export const VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION =
  "outer-virtualization-template.v1" as const

export const APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME = "template.json"

export const APPLE_VIRTUALIZATION_MACOS_GUEST_DESKTOP_CAPABILITY =
  "outer.macos-guest-desktop.v1" as const

const TemplateFileNameSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
)
const BoundedRefSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
)
const NonNegativeIntegerSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
)

export const AppleVirtualizationTemplateArtifactSchema = Schema.Struct({
  fileName: TemplateFileNameSchema,
  sha256Digest: AppleVirtualizationSha256DigestSchema,
  bytes: NonNegativeIntegerSchema,
})

export type AppleVirtualizationTemplateArtifact = Schema.Schema.Type<
  typeof AppleVirtualizationTemplateArtifactSchema
>

const NullableArtifactSchema = Schema.NullOr(
  AppleVirtualizationTemplateArtifactSchema,
)

export const AppleVirtualizationTemplateArtifactsSchema = Schema.Struct({
  baseDisk: AppleVirtualizationTemplateArtifactSchema,
  kernel: Schema.optional(AppleVirtualizationTemplateArtifactSchema),
  initialRamdisk: Schema.optional(NullableArtifactSchema),
  auxiliaryStorage: Schema.optional(AppleVirtualizationTemplateArtifactSchema),
  hardwareModel: Schema.optional(AppleVirtualizationTemplateArtifactSchema),
})

export const AppleVirtualizationTemplateExecServerSchema = Schema.Struct({
  artifactDigest: AppleVirtualizationSha256DigestSchema,
  protocolVersion: Schema.Literal(EXEC_FENCE_PROTOCOL_VERSION),
  port: Schema.Literal(APPLE_VIRTUALIZATION_EXEC_SERVER_PORT),
  contextId: Schema.Literal(APPLE_VIRTUALIZATION_GUEST_CONTEXT_ID),
})

export const APPLE_ATTACHED_EXEC_SERVER =
  "outer.attached-exec-server.v1" as const

const TemplateBodySchema = Schema.Struct({
  schemaVersion: Schema.Literal(VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION),
  templateId: BoundedRefSchema,
  guest: Schema.Struct({
    platform: AppleVirtualizationGuestPlatformSchema,
    architecture: Schema.Literal("aarch64"),
  }),
  artifacts: AppleVirtualizationTemplateArtifactsSchema,
  kernelCommandLine: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ),
  baseFingerprint: AppleVirtualizationSha256DigestSchema,
  execServer: Schema.optional(AppleVirtualizationTemplateExecServerSchema),
  attachedExecServer: Schema.optional(
    Schema.Literal(APPLE_ATTACHED_EXEC_SERVER),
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
  sealedAtEpochMs: NonNegativeIntegerSchema,
})

function templateBodyIsConsistent(
  body: Schema.Schema.Type<typeof TemplateBodySchema>,
) {
  if (body.guest.platform === "macos")
    return (
      body.artifacts.auxiliaryStorage !== undefined &&
      body.artifacts.hardwareModel !== undefined &&
      body.artifacts.kernel === undefined &&
      body.artifacts.initialRamdisk === undefined &&
      body.kernelCommandLine === undefined &&
      body.guestRuntimePacks === undefined &&
      body.execPackCache === undefined &&
      body.execServer === undefined &&
      body.attachedExecServer === APPLE_ATTACHED_EXEC_SERVER
    )
  if (
    body.execServer !== undefined ||
    body.attachedExecServer !== APPLE_ATTACHED_EXEC_SERVER ||
    body.guestDesktop !== undefined ||
    body.artifacts.kernel === undefined ||
    body.artifacts.initialRamdisk === undefined ||
    body.kernelCommandLine === undefined
  )
    return false
  return !(
    body.execPackCache !== undefined && body.guestRuntimePacks === undefined
  )
}

export const AppleVirtualizationTemplateDraftSchema = TemplateBodySchema.check(
  Schema.makeFilter((body) =>
    templateBodyIsConsistent(body)
      ? undefined
      : "Apple Virtualization template artifacts must match the guest platform.",
  ),
)

export type AppleVirtualizationTemplateDraft = Schema.Schema.Type<
  typeof AppleVirtualizationTemplateDraftSchema
>

export const AppleVirtualizationTemplateManifestSchema = Schema.Struct({
  ...TemplateBodySchema.fields,
  sealFingerprint: AppleVirtualizationSha256DigestSchema,
}).check(
  Schema.makeFilter((manifest) =>
    templateBodyIsConsistent(manifest)
      ? undefined
      : "Apple Virtualization template artifacts must match the guest platform.",
  ),
)

export type AppleVirtualizationTemplateManifest = Schema.Schema.Type<
  typeof AppleVirtualizationTemplateManifestSchema
>

export type AppleVirtualizationSealedTemplate = {
  readonly root: string
  readonly manifest: AppleVirtualizationTemplateManifest
  readonly profile: AppleVirtualizationGuestProfileDescriptor
  readonly brokerGuestProfile: AppleVirtualizationGuestProfile
  readonly platformArtifactDigests: AppleVirtualizationPlatformArtifactDigests
}

export class AppleVirtualizationTemplateError extends Schema.TaggedError<AppleVirtualizationTemplateError>()(
  "AppleVirtualizationTemplateError",
  {
    code: Schema.Literals([
      "template_manifest_invalid",
      "template_seal_broken",
      "template_artifact_missing",
      "template_artifact_tampered",
      "template_root_invalid",
      "template_io_failed",
    ]),
    message: Schema.String,
    templateRoot: Schema.String,
  },
) {}

export type AppleVirtualizationTemplateBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

export interface AppleVirtualizationTemplateServiceApi {
  readonly trustVerifiedRoot: (templateRoot: string) => Effect.Effect<void>
  readonly confirmTrustedRoot: (templateRoot: string) => Effect.Effect<void>
  readonly load: (
    templateRoot: string,
  ) => Effect.Effect<
    AppleVirtualizationSealedTemplate,
    AppleVirtualizationTemplateError
  >
  readonly seal: (input: {
    readonly templateRoot: string
    readonly draft: AppleVirtualizationTemplateBoundaryValue
  }) => Effect.Effect<
    AppleVirtualizationSealedTemplate,
    AppleVirtualizationTemplateError
  >
  readonly diskDigest: (input: {
    readonly template: AppleVirtualizationSealedTemplate
    readonly writableDiskBytes: number
  }) => Effect.Effect<
    AppleVirtualizationSha256Digest,
    AppleVirtualizationTemplateError
  >
}

export class AppleVirtualizationTemplateService extends Context.Service<
  AppleVirtualizationTemplateService,
  AppleVirtualizationTemplateServiceApi
>()("@outer/place-apple-virtualization/TemplateService") {}

const decodeManifest = Schema.decodeUnknownEffect(
  AppleVirtualizationTemplateManifestSchema,
  { onExcessProperty: "error" },
)
const decodeDraft = Schema.decodeUnknownEffect(
  AppleVirtualizationTemplateDraftSchema,
  { onExcessProperty: "error" },
)
const encodeManifest = Schema.encodeEffect(
  AppleVirtualizationTemplateManifestSchema,
)

function templateError(
  code: AppleVirtualizationTemplateError["code"],
  templateRoot: string,
  message: string,
) {
  return new AppleVirtualizationTemplateError({ code, message, templateRoot })
}

export function templateSealFingerprint(
  draft: AppleVirtualizationTemplateDraft,
) {
  return Schema.encodeEffect(AppleVirtualizationTemplateDraftSchema)(
    draft,
  ).pipe(
    Effect.orDie,
    Effect.flatMap((encoded) => digestText(canonicalJson(encoded))),
  )
}

const makeTemplateService = Effect.fnUntraced(function* (
  memoFile: string | undefined,
) {
  const fileSystem = yield* FileSystem
  const path = yield* Path
  const crypto = yield* Crypto.Crypto
  const rememberedDigests = yield* makeAppleVirtualizationRememberedDigests({
    memoFile,
  })
  const verifiedRoots = new Set<string>()
  const trustVerifiedRoot: AppleVirtualizationTemplateServiceApi["trustVerifiedRoot"] =
    (templateRoot) =>
      Effect.sync(() => {
        verifiedRoots.add(templateRoot)
      })
  const provideHost = <A, E>(
    effect: Effect.Effect<A, E, FileSystem | Path | Crypto.Crypto>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(FileSystem, fileSystem),
      Effect.provideService(Path, path),
      Effect.provideService(Crypto.Crypto, crypto),
    )

  const validateRoot = (templateRoot: string) =>
    Effect.gen(function* () {
      if (
        !path.isAbsolute(templateRoot) ||
        path.normalize(templateRoot) !== templateRoot
      ) {
        yield* Effect.fail(
          templateError(
            "template_root_invalid",
            templateRoot,
            "Apple Virtualization template root must be a canonical absolute path.",
          ),
        )
      }
      const info = yield* fileSystem
        .stat(templateRoot)
        .pipe(
          Effect.mapError(() =>
            templateError(
              "template_root_invalid",
              templateRoot,
              "Apple Virtualization template root is unavailable.",
            ),
          ),
        )
      if (info.type !== "Directory") {
        yield* Effect.fail(
          templateError(
            "template_root_invalid",
            templateRoot,
            "Apple Virtualization template root is not a directory.",
          ),
        )
      }
    })

  const verifyArtifact = (
    templateRoot: string,
    artifact: AppleVirtualizationTemplateArtifact,
  ) =>
    Effect.gen(function* () {
      const artifactPath = path.join(templateRoot, artifact.fileName)
      const info = yield* fileSystem
        .stat(artifactPath)
        .pipe(
          Effect.mapError(() =>
            templateError(
              "template_artifact_missing",
              templateRoot,
              `Apple Virtualization template artifact ${artifact.fileName} is missing.`,
            ),
          ),
        )
      if (info.type !== "File" || Number(info.size) !== artifact.bytes) {
        return yield* Effect.fail(
          templateError(
            "template_artifact_tampered",
            templateRoot,
            `Apple Virtualization template artifact ${artifact.fileName} changed size.`,
          ),
        )
      }
      if (verifiedRoots.has(templateRoot)) return artifactPath
      const observed = yield* rememberedDigests.digest(artifactPath)
      if (Option.isNone(observed))
        return yield* Effect.fail(
          templateError(
            "template_io_failed",
            templateRoot,
            `Apple Virtualization template artifact ${artifact.fileName} could not be read.`,
          ),
        )
      if (observed.value.digest !== artifact.sha256Digest) {
        return yield* Effect.fail(
          templateError(
            "template_artifact_tampered",
            templateRoot,
            `Apple Virtualization template artifact ${artifact.fileName} does not match its sealed digest.`,
          ),
        )
      }
      return artifactPath
    })

  const brokerGuestProfile = (
    templateRoot: string,
    manifest: AppleVirtualizationTemplateManifest,
  ): Effect.Effect<
    AppleVirtualizationGuestProfile,
    AppleVirtualizationTemplateError,
    FileSystem
  > =>
    Effect.gen(function* () {
      const artifacts = manifest.artifacts
      const baseDisk = yield* verifyArtifact(templateRoot, artifacts.baseDisk)
      const binding = (artifact: AppleVirtualizationTemplateArtifact) =>
        verifyArtifact(templateRoot, artifact).pipe(
          Effect.map((artifactPath) => ({
            path: artifactPath,
            sha256Digest: artifact.sha256Digest,
          })),
        )
      const baseDiskBinding = {
        path: baseDisk,
        sha256Digest: artifacts.baseDisk.sha256Digest,
      }
      if (manifest.guest.platform === "macos") {
        const { auxiliaryStorage, hardwareModel } = artifacts
        if (auxiliaryStorage === undefined || hardwareModel === undefined)
          return yield* Effect.fail(
            templateError(
              "template_manifest_invalid",
              templateRoot,
              "A macOS guest template needs its auxiliary storage and hardware model.",
            ),
          )
        const macosProfile: AppleVirtualizationGuestProfile = {
          kind: "macos",
          baseDisk: baseDiskBinding,
          auxiliaryStorage: yield* binding(auxiliaryStorage),
          hardwareModel: yield* binding(hardwareModel),
        }
        return macosProfile
      }
      const { kernel, initialRamdisk } = artifacts
      if (
        kernel === undefined ||
        initialRamdisk === undefined ||
        manifest.kernelCommandLine === undefined
      )
        return yield* Effect.fail(
          templateError(
            "template_manifest_invalid",
            templateRoot,
            "A Linux guest template needs its kernel and command line.",
          ),
        )
      const linuxProfile: AppleVirtualizationGuestProfile = {
        kind: "linux",
        kernel: yield* binding(kernel),
        initialRamdisk:
          initialRamdisk === null ? null : yield* binding(initialRamdisk),
        baseDisk: baseDiskBinding,
        kernelCommandLine: manifest.kernelCommandLine,
      }
      return linuxProfile
    })

  const assemble = (
    templateRoot: string,
    manifest: AppleVirtualizationTemplateManifest,
  ) =>
    Effect.gen(function* () {
      const { sealFingerprint: _, ...body } = manifest
      const expectedSeal = yield* templateSealFingerprint(body)
      if (expectedSeal !== manifest.sealFingerprint) {
        return yield* Effect.fail(
          templateError(
            "template_seal_broken",
            templateRoot,
            "Apple Virtualization template seal does not match its manifest.",
          ),
        )
      }
      const guestProfile = yield* brokerGuestProfile(templateRoot, manifest)
      const digests =
        manifest.artifacts.auxiliaryStorage !== undefined &&
        manifest.artifacts.hardwareModel !== undefined
          ? {
              hardwareModelDigest:
                manifest.artifacts.hardwareModel.sha256Digest,
              auxiliaryStorageDigest:
                manifest.artifacts.auxiliaryStorage.sha256Digest,
            }
          : yield* linuxGuestPlatformArtifactDigests
      return {
        root: templateRoot,
        manifest,
        profile: appleVirtualizationGuestProfile(manifest.guest.platform),
        brokerGuestProfile: guestProfile,
        platformArtifactDigests: digests,
      } satisfies AppleVirtualizationSealedTemplate
    })

  const readManifest = (templateRoot: string) =>
    Effect.gen(function* () {
      yield* validateRoot(templateRoot)
      const manifestPath = path.join(
        templateRoot,
        APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME,
      )
      const manifestText = yield* fileSystem
        .readFileString(manifestPath)
        .pipe(
          Effect.mapError(() =>
            templateError(
              "template_manifest_invalid",
              templateRoot,
              "Apple Virtualization template manifest is unavailable.",
            ),
          ),
        )
      const parsed = yield* Effect.try({
        try: (): AppleVirtualizationTemplateBoundaryValue =>
          JSON.parse(manifestText),
        catch: () =>
          templateError(
            "template_manifest_invalid",
            templateRoot,
            "Apple Virtualization template manifest is not JSON.",
          ),
      })
      return yield* decodeManifest(parsed).pipe(
        Effect.mapError(() =>
          templateError(
            "template_manifest_invalid",
            templateRoot,
            "Apple Virtualization template manifest failed strict decoding.",
          ),
        ),
      )
    })

  const load: AppleVirtualizationTemplateServiceApi["load"] = (templateRoot) =>
    provideHost(
      readManifest(templateRoot).pipe(
        Effect.flatMap((manifest) => assemble(templateRoot, manifest)),
      ),
    )

  const confirmTrustedRoot: AppleVirtualizationTemplateServiceApi["confirmTrustedRoot"] =
    (templateRoot) =>
      provideHost(
        Effect.gen(function* () {
          const manifest = yield* readManifest(templateRoot)
          const mismatched = yield* Effect.filter(
            Object.values(manifest.artifacts).flatMap((artifact) =>
              artifact ? [artifact] : [],
            ),
            (artifact) =>
              rememberedDigests
                .digest(path.join(templateRoot, artifact.fileName))
                .pipe(
                  Effect.map(
                    (observed) =>
                      Option.isSome(observed) &&
                      observed.value.digest !== artifact.sha256Digest,
                  ),
                ),
          )
          if (mismatched.length === 0) return
          yield* Effect.sync(() => {
            verifiedRoots.delete(templateRoot)
          })
          yield* Effect.logWarning(
            "Apple Virtualization template artifacts do not match their seal, so the release's template is checked in full again.",
            {
              templateRoot,
              artifacts: mismatched.map((artifact) => artifact.fileName),
            },
          )
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Apple Virtualization could not confirm the release's template digests.",
            error.message,
          ),
        ),
      )

  const seal: AppleVirtualizationTemplateServiceApi["seal"] = (input) =>
    provideHost(
      Effect.gen(function* () {
        yield* validateRoot(input.templateRoot)
        const draft = yield* decodeDraft(input.draft).pipe(
          Effect.mapError(() =>
            templateError(
              "template_manifest_invalid",
              input.templateRoot,
              "Apple Virtualization template draft failed strict decoding.",
            ),
          ),
        )
        const sealFingerprint = yield* templateSealFingerprint(draft)
        const manifest = yield* decodeManifest({
          ...draft,
          sealFingerprint,
        }).pipe(
          Effect.mapError(() =>
            templateError(
              "template_manifest_invalid",
              input.templateRoot,
              "Apple Virtualization template manifest could not be sealed.",
            ),
          ),
        )
        const sealed = yield* assemble(input.templateRoot, manifest)
        const encoded = yield* encodeManifest(manifest).pipe(Effect.orDie)
        const manifestPath = path.join(
          input.templateRoot,
          APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME,
        )
        yield* fileSystem
          .writeFileString(manifestPath, `${canonicalJson(encoded)}\n`)
          .pipe(
            Effect.mapError(() =>
              templateError(
                "template_io_failed",
                input.templateRoot,
                "Apple Virtualization template manifest could not be written.",
              ),
            ),
          )
        const artifactNames = Object.values(manifest.artifacts).flatMap(
          (artifact) => (artifact ? [artifact.fileName] : []),
        )
        for (const fileName of [
          ...artifactNames,
          APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME,
        ]) {
          yield* fileSystem
            .chmod(path.join(input.templateRoot, fileName), 0o444)
            .pipe(
              Effect.mapError(() =>
                templateError(
                  "template_io_failed",
                  input.templateRoot,
                  `Apple Virtualization template artifact ${fileName} could not be sealed read-only.`,
                ),
              ),
            )
        }
        return sealed
      }),
    )

  const diskDigest: AppleVirtualizationTemplateServiceApi["diskDigest"] = (
    input,
  ) => {
    const base = input.template.manifest.artifacts.baseDisk
    if (base.bytes === input.writableDiskBytes)
      return Effect.succeed(base.sha256Digest)
    if (base.bytes > input.writableDiskBytes)
      return Effect.fail(
        templateError(
          "template_io_failed",
          input.template.root,
          "Apple Virtualization template base disk is larger than the VM's disk.",
        ),
      )
    return appleGrownDiskDigest({
      baseDigest: base.sha256Digest,
      bytes: input.writableDiskBytes,
    }).pipe(provideHost)
  }

  return AppleVirtualizationTemplateService.of({
    trustVerifiedRoot,
    confirmTrustedRoot,
    load,
    seal,
    diskDigest,
  })
})

export const appleVirtualizationTemplateLive = Layer.effect(
  AppleVirtualizationTemplateService,
  Effect.gen(function* () {
    const path = yield* Path
    const memo = yield* appleVirtualizationDataRoot
    return yield* makeTemplateService(
      memo.configured
        ? path.join(
            memo.dataRoot,
            "apple-virtualization",
            "template-digests.json",
          )
        : undefined,
    )
  }),
)

export const appleVirtualizationTemplateRemembering = (memoFile: string) =>
  Layer.effect(
    AppleVirtualizationTemplateService,
    makeTemplateService(memoFile),
  )

export function loadAppleVirtualizationTemplate(templateRoot: string) {
  return Effect.flatMap(AppleVirtualizationTemplateService, (service) =>
    service.load(templateRoot),
  )
}

export function describeTemplateArtifact(input: {
  readonly templateRoot: string
  readonly fileName: string
}): Effect.Effect<
  AppleVirtualizationTemplateArtifact,
  AppleVirtualizationTemplateError,
  FileSystem | Path
> {
  return Effect.gen(function* () {
    const path = yield* Path
    const observed = yield* digestFile({
      path: path.join(input.templateRoot, input.fileName),
    }).pipe(
      Effect.mapError(() =>
        templateError(
          "template_artifact_missing",
          input.templateRoot,
          `Apple Virtualization template artifact ${input.fileName} could not be digested.`,
        ),
      ),
    )
    return {
      fileName: input.fileName,
      sha256Digest: observed.digest,
      bytes: observed.bytes,
    }
  })
}

export const currentSealEpochMs = Clock.currentTimeMillis

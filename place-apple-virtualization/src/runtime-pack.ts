import type {
  PluginRuntimePackEntrypoint,
  PluginRuntimePackHostControl,
} from "@outer/authoring"
import { appleTemplateLabels } from "#apple-virtualization/template-labels"
import { runtimePackVersionSatisfies } from "@outer/services/runtime-executable"
import { Data, Effect, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
  type AppleVirtualizationIdentity,
  appleVirtualizationIdentityFor,
  appleVirtualizationLinuxIdentity,
} from "#apple-virtualization/driver"
import { AppleVirtualizationGuestPlatformSchema } from "@outermachines/visor/apple/guest-profiles"
import { AppleVirtualizationHelperAttestationPolicySchema } from "@outermachines/visor/apple/helper-attestation"
import {
  AppleVirtualizationProviderConfigurationSchema,
  configuredTemplateRoot,
  VIRTUALIZATION_COMPUTER_CONFIGURATION_SCHEMA_VERSION,
} from "#apple-virtualization/provider-configuration"
import { AppleVirtualizationTemplateService } from "@outermachines/visor/apple/template"
import {
  APPLE_VIRTUALIZATION_HOST_DISK_RESERVE_BYTES,
  VIRTUALIZATION_CAPACITY_POLICY_SCHEMA_VERSION,
} from "@outermachines/visor/apple/host-probe"
import {
  AppleVirtualizationSha256DigestSchema,
  digestFile,
} from "@outermachines/visor/apple/digest"
import * as Base64 from "effect/encoding/Base64"

export const APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION =
  "outer.apple-virtualization.configure.v1" as const
export const APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION =
  "outer.apple-virtualization.release.v1" as const
const APPLE_VIRTUALIZATION_CONFIGURE_REFUSAL_SCHEMA_VERSION =
  "outer.apple-virtualization.configure-refusal.v1" as const

export { APPLE_VIRTUALIZATION_RUNTIME_PACK_ID }
export const APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION = "0.33.0"
export const APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION_RANGE = "^0.33.0"
export const APPLE_MACOS_RUNTIME_PACK_VERSION = "0.32.0"
export const APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE = "^0.32.0"
export const APPLE_MACOS_RELEASE_REFRESHABLE_RANGE = "^0.32.0"

export const appleVirtualizationReleaseVersionFor = (
  templateDirectory: "linux" | "macos",
) =>
  templateDirectory === "macos"
    ? {
        version: APPLE_MACOS_RUNTIME_PACK_VERSION,
        range: APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
      }
    : {
        version: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
        range: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION_RANGE,
      }
export const APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT =
  "configure-apple-virtualization"
export const APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST = "release.json"
export const APPLE_VIRTUALIZATION_MACOS_PLACE_CPUS = 4
export const APPLE_VIRTUALIZATION_MACOS_PLACE_MEMORY_BYTES = 8_589_934_592
export const APPLE_VIRTUALIZATION_MACOS_MAXIMUM_PLACES = 2

const ReferenceSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
export const AppleVirtualizationRuntimePackRequestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION),
  computerId: ReferenceSchema,
  gatewayInstanceRef: ReferenceSchema,
  privateStateRoot: Schema.String.check(Schema.isPattern(/^\/.{1,4095}$/u)),
})
export const AppleVirtualizationRuntimePackReleaseSchema = Schema.Struct({
  schemaVersion: Schema.Literal(APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION),
  version: Schema.String,
  helperFileName: Schema.Literal("visor-apple-helper"),
  templateDirectory: AppleVirtualizationGuestPlatformSchema,
  templateSealFingerprint: AppleVirtualizationSha256DigestSchema,
  helperAttestationPolicy: AppleVirtualizationHelperAttestationPolicySchema,
})

const AppleVirtualizationRuntimePackErrorCodeSchema = Schema.Literals([
  "supply_unavailable",
  "invalid_configuration",
  "release_mismatch",
  "release_version_outside_range",
])

export class AppleVirtualizationRuntimePackError extends Data.TaggedError(
  "AppleVirtualizationRuntimePackError",
)<{
  readonly code: Schema.Schema.Type<
    typeof AppleVirtualizationRuntimePackErrorCodeSchema
  >
  readonly message: string
}> {}

const failure = (
  code: AppleVirtualizationRuntimePackError["code"],
  message: string,
) => new AppleVirtualizationRuntimePackError({ code, message })

const APPLE_VIRTUALIZATION_REFUSAL_MESSAGE_LENGTH = 1024

const AppleVirtualizationRuntimePackRefusalSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(
      APPLE_VIRTUALIZATION_CONFIGURE_REFUSAL_SCHEMA_VERSION,
    ),
    code: AppleVirtualizationRuntimePackErrorCodeSchema,
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(APPLE_VIRTUALIZATION_REFUSAL_MESSAGE_LENGTH),
    ),
  }),
)

export const encodeAppleVirtualizationRuntimePackRefusal = (
  error: AppleVirtualizationRuntimePackError,
) =>
  Schema.encodeEffect(AppleVirtualizationRuntimePackRefusalSchema)({
    schemaVersion: APPLE_VIRTUALIZATION_CONFIGURE_REFUSAL_SCHEMA_VERSION,
    code: error.code,
    message: error.message.slice(
      0,
      APPLE_VIRTUALIZATION_REFUSAL_MESSAGE_LENGTH,
    ),
  })

export const appleVirtualizationRuntimePackRefusal = (input: {
  readonly stdoutBase64: string
  readonly fallback: string
}) =>
  Effect.fromResult(Base64.decodeString(input.stdoutBase64)).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(AppleVirtualizationRuntimePackRefusalSchema),
    ),
    Effect.map(
      (refusal) =>
        `The installed Apple Virtualization release refused to configure this provider: ${refusal.message}`,
    ),
    Effect.orElseSucceed(() => input.fallback),
    Effect.tap((reason) => Effect.logWarning(reason)),
  )

export const decodeAppleVirtualizationRelease = (manifest: string) =>
  Schema.decodeUnknownEffect(
    Schema.fromJsonString(AppleVirtualizationRuntimePackReleaseSchema),
  )(manifest).pipe(
    Effect.mapError(() =>
      failure(
        "release_mismatch",
        "The Apple Virtualization release manifest is malformed.",
      ),
    ),
    Effect.filterOrFail(
      (release) =>
        runtimePackVersionSatisfies(
          release.version,
          appleVirtualizationReleaseVersionFor(release.templateDirectory).range,
        ),
      (release) => {
        const taken = appleVirtualizationReleaseVersionFor(
          release.templateDirectory,
        )
        return failure(
          "release_version_outside_range",
          `release_version_outside_range: the Apple Virtualization release is ${release.version}, and this plugin takes ${taken.range}; build release ${taken.version} from this Outer's source and install it with install:local-release.`,
        )
      },
    ),
  )

export function configureInstalledAppleVirtualizationRuntimePack(input: {
  readonly releaseRoot: string
  readonly request: Schema.Schema.Type<
    typeof AppleVirtualizationRuntimePackRequestSchema
  >
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const templates = yield* AppleVirtualizationTemplateService
    const release = yield* fileSystem
      .readFileString(
        path.join(
          input.releaseRoot,
          APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
        ),
      )
      .pipe(
        Effect.mapError(() =>
          failure(
            "release_mismatch",
            "The admitted Apple Virtualization release manifest is missing.",
          ),
        ),
        Effect.flatMap(decodeAppleVirtualizationRelease),
      )
    const templateRoot = path.join(input.releaseRoot, release.templateDirectory)
    yield* templates.trustVerifiedRoot(templateRoot)
    const template = yield* templates
      .load(templateRoot)
      .pipe(
        Effect.mapError(() =>
          failure(
            "release_mismatch",
            "The admitted guest template does not match its sealed artifacts.",
          ),
        ),
      )
    if (
      template.manifest.guest.platform !== release.templateDirectory ||
      template.manifest.sealFingerprint !== release.templateSealFingerprint
    )
      return yield* Effect.fail(
        failure(
          "release_mismatch",
          "The release must carry its exact sealed guest template.",
        ),
      )
    const macos = release.templateDirectory === "macos"
    const helperPath = path.join(input.releaseRoot, release.helperFileName)
    const helper = yield* digestFile({ path: helperPath }).pipe(
      Effect.mapError(() =>
        failure("release_mismatch", "The release broker helper is unreadable."),
      ),
    )
    if (
      helper.digest !==
      release.helperAttestationPolicy.expectedHelperArtifactDigest
    )
      return yield* Effect.fail(
        failure(
          "release_mismatch",
          "The release broker helper does not match its signing policy.",
        ),
      )
    yield* fileSystem
      .makeDirectory(input.request.privateStateRoot, {
        recursive: true,
        mode: 0o700,
      })
      .pipe(
        Effect.mapError(() =>
          failure(
            "invalid_configuration",
            "The provider's private state directory could not be created.",
          ),
        ),
      )
    return yield* Schema.decodeUnknownEffect(
      AppleVirtualizationProviderConfigurationSchema,
    )({
      schemaVersion: VIRTUALIZATION_COMPUTER_CONFIGURATION_SCHEMA_VERSION,
      providerId: appleVirtualizationIdentityFor(release.templateDirectory)
        .providerId,
      computerId: input.request.computerId,
      gatewayInstanceRef: input.request.gatewayInstanceRef,
      privateStateRoot: input.request.privateStateRoot,
      helperPath,
      helperAttestationPolicy: release.helperAttestationPolicy,
      templateRoots: macos
        ? { linux: null, macos: templateRoot }
        : { linux: templateRoot },
      capacityPolicy: {
        schemaVersion: VIRTUALIZATION_CAPACITY_POLICY_SCHEMA_VERSION,
        perPlace: {
          cpuCount: macos ? APPLE_VIRTUALIZATION_MACOS_PLACE_CPUS : 2,
          memoryBytes: macos
            ? APPLE_VIRTUALIZATION_MACOS_PLACE_MEMORY_BYTES
            : (appleTemplateLabels(template.manifest).guestRuntimePacks
                ?.placeMemoryBytes ?? 1_073_741_824),
          writableDiskBytes: template.manifest.artifacts.baseDisk.bytes,
        },
        hostReserve: {
          cpuCount: 1,
          memoryBytes: 1_073_741_824,
          diskBytes: APPLE_VIRTUALIZATION_HOST_DISK_RESERVE_BYTES,
        },
        networkMode: macos ? "none" : "nat",
        ...(macos
          ? {
              maximumPlaces: APPLE_VIRTUALIZATION_MACOS_MAXIMUM_PLACES,
            }
          : {}),
      },
    }).pipe(
      Effect.mapError(() =>
        failure(
          "invalid_configuration",
          "The installed Linux runtime pack could not produce a valid provider configuration.",
        ),
      ),
    )
  })
}

export type AppleVirtualizationRuntimePackContext = {
  readonly runtimePacks?: Readonly<Record<string, PluginRuntimePackEntrypoint>>
  readonly hostControl?: {
    readonly runtimePack: Pick<PluginRuntimePackHostControl, "execute">
    readonly place?: import("@outer/authoring").PluginHostControl["place"]
  }
  readonly storage?: { readonly serviceDataDir: string }
  readonly placeComputerId?: string
  readonly placeGatewayRef?: string
}

export function configureAppleVirtualizationFromRuntimePack(
  context: AppleVirtualizationRuntimePackContext,
  identity: AppleVirtualizationIdentity = appleVirtualizationLinuxIdentity,
) {
  return Effect.gen(function* () {
    const path = yield* Path
    const pack = context.runtimePacks?.[identity.runtimePackId]
    const host = context.hostControl?.runtimePack
    if (
      !pack ||
      pack.packId !== identity.runtimePackId ||
      pack.entrypoint !== APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT ||
      !host ||
      !context.storage
    )
      return yield* Effect.fail(
        failure(
          "supply_unavailable",
          "The installed Apple Virtualization plugin is waiting for its admitted runtime pack.",
        ),
      )
    const request = yield* Schema.decodeUnknownEffect(
      AppleVirtualizationRuntimePackRequestSchema,
    )({
      schemaVersion: APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION,
      computerId: context.placeComputerId,
      gatewayInstanceRef: context.placeGatewayRef,
      privateStateRoot: path.join(context.storage.serviceDataDir, "place"),
    }).pipe(
      Effect.mapError(() =>
        failure(
          "invalid_configuration",
          "The host did not supply the exact computer and private storage for this provider.",
        ),
      ),
    )
    const result = yield* Effect.tryPromise({
      try: () =>
        host.execute({
          grantRef: pack.grantRef,
          args: ["configure", JSON.stringify(request)],
          environment: {},
          timeoutMs: 30_000,
        }),
      catch: () =>
        failure(
          "supply_unavailable",
          "The admitted runtime pack could not configure this provider.",
        ),
    })
    if (result.status !== 0 || result.timedOut)
      return yield* Effect.fail(
        failure(
          "supply_unavailable",
          yield* appleVirtualizationRuntimePackRefusal({
            stdoutBase64: result.stdoutBase64,
            fallback:
              "The admitted runtime pack did not finish configuring this provider.",
          }),
        ),
      )
    const output = yield* Effect.fromResult(
      Base64.decodeString(result.stdoutBase64),
    ).pipe(
      Effect.mapError(() =>
        failure(
          "invalid_configuration",
          "The runtime pack configuration output is not valid text.",
        ),
      ),
    )
    const configuration = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(AppleVirtualizationProviderConfigurationSchema),
    )(output).pipe(
      Effect.mapError(() =>
        failure(
          "invalid_configuration",
          "The runtime pack returned an invalid provider configuration.",
        ),
      ),
    )
    if (
      configuration.computerId !== request.computerId ||
      configuration.gatewayInstanceRef !== request.gatewayInstanceRef ||
      configuration.privateStateRoot !== request.privateStateRoot ||
      configuredTemplateRoot(configuration) === null
    )
      return yield* Effect.fail(
        failure(
          "invalid_configuration",
          "The runtime pack configuration does not bind the requested computer and private storage.",
        ),
      )
    return configuration
  })
}

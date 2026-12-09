import {
  placeError,
  type PlaceHostBrokerAdmission,
} from "@outer/services/place"
import { runtimePackVersionSatisfies } from "@outer/services/runtime-executable"
import { Cache, Effect, Exit, Option, Ref, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import {
  AppleVirtualizationComputerProbeReportSchema,
  probeAppleVirtualizationComputer,
} from "#apple-virtualization/capability-report"
import { APPLE_OUTER_NAMES } from "#apple-virtualization/template-labels"
import {
  AppleVirtualizationSha256DigestSchema,
  appleVirtualizationFileIdentity,
} from "@outermachines/visor/apple/digest"
import { AppleVirtualizationGuestProfileDescriptorSchema } from "@outermachines/visor/apple/guest-profiles"
import { AppleVirtualizationHelperObservationSchema } from "@outermachines/visor/apple/helper-attestation"
import { AppleVirtualizationHelperObservationService } from "@outermachines/visor/apple/helper-observation"
import type { AppleVirtualizationIdentity } from "#apple-virtualization/driver"
import { AppleVirtualizationGuestProfileSchema } from "@outermachines/visor/apple/protocol"
import {
  AppleVirtualizationProviderConfigurationSchema,
  appleVirtualizationPlaceDiskBytes,
  configuredTemplateRoot,
  type AppleVirtualizationProviderConfiguration,
} from "#apple-virtualization/provider-configuration"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
  appleVirtualizationReleaseVersionFor,
  appleVirtualizationRuntimePackRefusal,
  APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION,
} from "#apple-virtualization/runtime-pack"
import {
  AppleVirtualizationTemplateManifestSchema,
  AppleVirtualizationTemplateService,
  type AppleVirtualizationTemplateServiceApi,
} from "@outermachines/visor/apple/template"
import * as Base64 from "effect/encoding/Base64"

export const makeAppleCapabilityTemplateSnapshots = (
  templates: AppleVirtualizationTemplateServiceApi,
) =>
  Effect.gen(function* () {
    const snapshots = yield* Cache.makeWith(templates.load, {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? 60_000 : 0),
    })
    const service: AppleVirtualizationTemplateServiceApi = {
      ...templates,
      load: (root: string) => Cache.get(snapshots, root),
    }
    return service
  })

export const AppleVirtualizationHostInspectionSchema = Schema.Struct({
  configuration: AppleVirtualizationProviderConfigurationSchema,
  helperObservation: AppleVirtualizationHelperObservationSchema,
  report: AppleVirtualizationComputerProbeReportSchema,
  template: Schema.Struct({
    root: Schema.NonEmptyString,
    manifest: AppleVirtualizationTemplateManifestSchema,
    profile: AppleVirtualizationGuestProfileDescriptorSchema,
    brokerGuestProfile: AppleVirtualizationGuestProfileSchema,
    platformArtifactDigests: Schema.Struct({
      hardwareModelDigest: AppleVirtualizationSha256DigestSchema,
      auxiliaryStorageDigest: AppleVirtualizationSha256DigestSchema,
    }),
  }),
  templateDiskDigest: AppleVirtualizationSha256DigestSchema,
}).check(
  Schema.makeFilter((snapshot) =>
    snapshot.configuration.templateRoots[
      snapshot.template.profile.guestPlatform
    ] === snapshot.template.root &&
    snapshot.configuration.privateStateRoot ===
      snapshot.report.hostFacts.stateRoot
      ? undefined
      : "Native host inspection must bind one configured guest template and private state root.",
  ),
)

export type AppleVirtualizationHostInspection = Schema.Schema.Type<
  typeof AppleVirtualizationHostInspectionSchema
>

const refused = (message: string) =>
  placeError({ code: "validation_failed", message })

const ReleaseVersionSchema = Schema.fromJsonString(
  Schema.Struct({ version: Schema.String }),
)

const outdatedRelease = (identity: AppleVirtualizationIdentity, held: string) =>
  identity.guestPlatform === "macos"
    ? `this Outer needs ${identity.runtimePackId} ${appleVirtualizationReleaseVersionFor("macos").range}, and this computer holds ${held}, a macOS image an older Outer built. Publish this Outer's plugins and VM packs to its release server (bun run release:local:plugins on the computer that builds them), then choose Set up to build the macOS image again.`
    : `this Outer needs ${identity.runtimePackId} ${appleVirtualizationReleaseVersionFor("linux").range}, and this computer holds ${held}, from the plugin build its release server lists. Publish this Outer's plugins and VM packs to that release server (bun run release:local:plugins on the computer that builds them), then choose Set up.`

const heldReleaseVersion = (helperPath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    return yield* fileSystem
      .readFileString(
        path.join(
          path.dirname(helperPath),
          APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
        ),
      )
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ReleaseVersionSchema)),
        Effect.map((release) => release.version),
        Effect.option,
      )
  })

export function configureAppleVirtualizationHost(
  admission: PlaceHostBrokerAdmission,
  identity: AppleVirtualizationIdentity,
) {
  return Effect.gen(function* () {
    const packs = admission.runtimePacks.filter(
      (pack) =>
        pack.packId === identity.runtimePackId &&
        pack.entrypoint === APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
    )
    if (packs.length !== 1)
      return yield* Effect.fail(
        refused("Native host requires one admitted runtime-pack configurator."),
      )
    const request = {
      schemaVersion: APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION,
      computerId: admission.caller.computerId,
      gatewayInstanceRef: `gateway-computer:${admission.caller.computerId}`,
      privateStateRoot: admission.caller.privateStateRoot,
    }
    const result = yield* admission.executeRuntimePack({
      grantRef: packs[0]!.grantRef,
      args: ["configure", JSON.stringify(request)],
      environment: {},
      timeoutMs: 30_000,
    })
    if (result.status !== 0 || result.timedOut)
      return yield* Effect.fail(
        refused(
          yield* appleVirtualizationRuntimePackRefusal({
            stdoutBase64: result.stdoutBase64,
            fallback: "Admitted native runtime-pack configuration failed.",
          }),
        ),
      )
    const output = yield* Effect.fromResult(
      Base64.decodeString(result.stdoutBase64),
    )
    const configuration = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(AppleVirtualizationProviderConfigurationSchema),
    )(output)
    if (
      configuration.providerId !== identity.providerId ||
      configuration.computerId !== request.computerId ||
      configuration.gatewayInstanceRef !== request.gatewayInstanceRef ||
      configuration.privateStateRoot !== request.privateStateRoot ||
      configuredTemplateRoot(configuration) === null
    )
      return yield* Effect.fail(
        refused("Native runtime pack returned foreign host configuration."),
      )
    const held = yield* heldReleaseVersion(configuration.helperPath)
    if (
      Option.isSome(held) &&
      !runtimePackVersionSatisfies(
        held.value,
        appleVirtualizationReleaseVersionFor(identity.guestPlatform).range,
      )
    )
      return yield* Effect.fail(refused(outdatedRelease(identity, held.value)))
    const templates = yield* AppleVirtualizationTemplateService
    for (const root of [
      configuration.templateRoots.linux,
      configuration.templateRoots.macos,
    ])
      if (root) yield* templates.trustVerifiedRoot(root)
    return configuration
  })
}

const releaseStamp = (
  configuration: AppleVirtualizationProviderConfiguration,
) =>
  Effect.gen(function* () {
    const path = yield* Path
    const stamps = yield* Effect.forEach(
      [
        path.join(
          path.dirname(configuration.helperPath),
          APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
        ),
        configuration.helperPath,
      ],
      appleVirtualizationFileIdentity,
    )
    return stamps
      .map((stamp) => (Option.isSome(stamp) ? stamp.value.stamp : "absent"))
      .join("|")
  })

export const makeAppleVirtualizationHostConfigurations = (
  identity: AppleVirtualizationIdentity,
) =>
  Effect.gen(function* () {
    const known = yield* Ref.make(
      new Map<
        string,
        {
          readonly stamp: string
          readonly configuration: AppleVirtualizationProviderConfiguration
        }
      >(),
    )
    return (admission: PlaceHostBrokerAdmission) =>
      Effect.gen(function* () {
        const key = JSON.stringify([
          admission.caller.computerId,
          admission.caller.privateStateRoot,
          admission.runtimePacks.map((pack) => pack.grantRef),
        ])
        const held = (yield* Ref.get(known)).get(key)
        if (
          held !== undefined &&
          (yield* releaseStamp(held.configuration)) === held.stamp
        )
          return held.configuration
        const configuration = yield* configureAppleVirtualizationHost(
          admission,
          identity,
        )
        const stamp = yield* releaseStamp(configuration)
        yield* Ref.update(known, (current) =>
          new Map(current).set(key, { stamp, configuration }),
        )
        return configuration
      })
  })

export function inspectConfiguredAppleVirtualizationHost(
  configuration: AppleVirtualizationProviderConfiguration,
) {
  return Effect.gen(function* () {
    const templateRoot = configuredTemplateRoot(configuration)
    if (templateRoot === null)
      return yield* Effect.fail(
        refused("Native host inspection requires a guest template."),
      )
    const templates = yield* AppleVirtualizationTemplateService
    const template = yield* templates
      .load(templateRoot)
      .pipe(Effect.withSpan("AppleVirtualizationHostInspection.template"))
    const observations = yield* AppleVirtualizationHelperObservationService
    const helperObservation = yield* observations
      .observe({ helperPath: configuration.helperPath })
      .pipe(
        Effect.withSpan("AppleVirtualizationHostInspection.helperObservation"),
      )
    const { computerId: _, ...probeConfiguration } = configuration
    const report = yield* probeAppleVirtualizationComputer({
      configuration: probeConfiguration,
      helperObservation,
    }).pipe(
      Effect.provideService(AppleVirtualizationTemplateService, {
        ...templates,
        load: (root) =>
          root === template.root
            ? Effect.succeed(template)
            : templates.load(root),
      }),
      Effect.withSpan("AppleVirtualizationHostInspection.probe"),
    )
    const templateDiskDigest = yield* templates
      .diskDigest({
        template,
        writableDiskBytes: appleVirtualizationPlaceDiskBytes({ configuration }),
        grownDiskLabel: APPLE_OUTER_NAMES.grownDiskLabel,
      })
      .pipe(Effect.withSpan("AppleVirtualizationHostInspection.diskDigest"))
    return yield* Schema.decodeUnknownEffect(
      AppleVirtualizationHostInspectionSchema,
    )({
      configuration,
      helperObservation,
      report,
      template,
      templateDiskDigest,
    })
  })
}

import {
  PlaceError,
  placeError,
  placeErrorFromVisor,
  type PlaceHostBrokerCaller,
  type PlaceHostValidatorBinding,
} from "@outer/services/place"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { canonicalJson, digestText } from "@outermachines/visor/apple/digest"
import { VisorError } from "@outermachines/visor/shared/errors"
import {
  AppleVirtualizationProviderConfigurationSchema,
  configuredTemplateRoot,
  type AppleVirtualizationProviderConfiguration,
} from "#apple-virtualization/provider-configuration"
import * as Crypto from "@outer/utils/crypto"

const APPLE_VM_SETUP_HOST_ENROLLMENT_SCHEMA_VERSION =
  "outer.apple-vm-setup-host-enrollment.v1" as const

const MAXIMUM_ENROLLMENT_BYTES = 1024 * 1024

export const AppleVmSetupHostEnrollmentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(APPLE_VM_SETUP_HOST_ENROLLMENT_SCHEMA_VERSION),
  caller: Schema.Struct({
    pluginId: Schema.NonEmptyString,
    pluginKey: Schema.NonEmptyString,
    artifactFingerprint: Schema.NonEmptyString,
    principalFingerprint: Schema.NonEmptyString,
    computerId: Schema.NonEmptyString,
    privateStateRoot: Schema.NonEmptyString,
  }),
  configuration: AppleVirtualizationProviderConfigurationSchema,
})

export type AppleVmSetupHostEnrollment =
  typeof AppleVmSetupHostEnrollmentSchema.Type

const refused = (message: string) => (cause?: unknown) =>
  placeError({
    code: "provider_unavailable",
    message,
    retryable: true,
    cause,
  })

const artifactFingerprint = (fingerprint: string) =>
  fingerprint.startsWith("sha256:") ? fingerprint : `sha256:${fingerprint}`

export const appleVmSetupHostBindsCaller = (
  caller: Pick<
    PlaceHostBrokerCaller,
    "pluginId" | "computerId" | "artifactFingerprint"
  >,
  binding: PlaceHostValidatorBinding,
) =>
  caller.pluginId === binding.provider.providerId &&
  caller.computerId === binding.provider.locus.computer.computerId &&
  artifactFingerprint(caller.artifactFingerprint) ===
    binding.provider.providerFingerprint

export const makeAppleVmSetupHostEnrollments = (dataRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const root = path.join(
      dataRoot,
      "native-host-recovery",
      "apple-virtualization",
    )
    const location = (input: {
      readonly providerId: string
      readonly computerId: string
    }) =>
      digestText(canonicalJson({ ...input })).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.map((digest) =>
          path.join(root, `vm-setup-host-${digest.slice(7)}.json`),
        ),
      )
    const decode = Schema.decodeUnknownEffect(
      Schema.fromJsonString(AppleVmSetupHostEnrollmentSchema),
      { onExcessProperty: "error" },
    )
    const validate = (enrollment: AppleVmSetupHostEnrollment) =>
      Effect.gen(function* () {
        const configuration = enrollment.configuration
        if (
          configuration.computerId !== enrollment.caller.computerId ||
          configuration.gatewayInstanceRef !==
            `gateway-computer:${enrollment.caller.computerId}` ||
          configuration.privateStateRoot !==
            enrollment.caller.privateStateRoot ||
          configuredTemplateRoot(configuration) === null
        )
          yield* Effect.fail(
            refused(
              "The retained VM setup host configuration does not bind its host caller.",
            )(),
          )
        const brokerRoot = path.resolve(dataRoot, "native-host-brokers")
        const relative = path.relative(
          brokerRoot,
          path.resolve(configuration.privateStateRoot),
        )
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
          yield* Effect.fail(
            refused(
              "The retained VM setup host state must remain inside the trusted native broker root.",
            )(),
          )
        const actual = yield* fs.realPath(configuration.privateStateRoot)
        const expected = path.join(
          yield* fs.realPath(dataRoot),
          "native-host-brokers",
          relative,
        )
        if (actual !== expected)
          yield* Effect.fail(
            refused("The retained VM setup host state root was redirected.")(),
          )
      })
    const retain = (input: {
      readonly caller: PlaceHostBrokerCaller
      readonly configuration: AppleVirtualizationProviderConfiguration
    }) =>
      Effect.gen(function* () {
        const enrollment = yield* Schema.decodeUnknownEffect(
          AppleVmSetupHostEnrollmentSchema,
        )({
          schemaVersion: APPLE_VM_SETUP_HOST_ENROLLMENT_SCHEMA_VERSION,
          caller: { ...input.caller },
          configuration: input.configuration,
        })
        yield* validate(enrollment)
        yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 })
        const expectedRoot = path.join(
          yield* fs.realPath(dataRoot),
          "native-host-recovery",
          "apple-virtualization",
        )
        if ((yield* fs.realPath(root)) !== expectedRoot)
          yield* Effect.fail(
            refused("The VM setup host enrollment root was redirected.")(),
          )
        const file = yield* location({
          providerId: enrollment.caller.pluginId,
          computerId: enrollment.caller.computerId,
        })
        const contents = canonicalJson(enrollment)
        if (
          new TextEncoder().encode(contents).byteLength >
          MAXIMUM_ENROLLMENT_BYTES
        )
          yield* Effect.fail(
            refused("The VM setup host enrollment exceeds its byte limit.")(),
          )
        const retained = yield* fs
          .readFileString(file)
          .pipe(Effect.orElseSucceed(() => null))
        if (retained === contents) return
        const temporary = `${file}.${yield* crypto.randomUUIDv4}.pending`
        yield* fs
          .writeFileString(temporary, contents, { flag: "wx", mode: 0o600 })
          .pipe(
            Effect.andThen(fs.rename(temporary, file)),
            Effect.onError(() =>
              fs.remove(temporary, { force: true }).pipe(Effect.ignore),
            ),
          )
      }).pipe(
        Effect.mapError(
          refused("The VM setup host enrollment could not be retained."),
        ),
      )
    const load = (binding: PlaceHostValidatorBinding) =>
      Effect.gen(function* () {
        const file = yield* location({
          providerId: binding.provider.providerId,
          computerId: binding.provider.locus.computer.computerId,
        })
        const expected = path.join(
          yield* fs.realPath(dataRoot),
          "native-host-recovery",
          "apple-virtualization",
          path.basename(file),
        )
        if (!(yield* fs.exists(file)))
          return Option.none<AppleVmSetupHostEnrollment>()
        if ((yield* fs.realPath(file)) !== expected)
          return yield* Effect.fail(
            refused("The VM setup host enrollment was redirected.")(),
          )
        const info = yield* fs.stat(file)
        if (
          info.type !== "File" ||
          Number(info.size) > MAXIMUM_ENROLLMENT_BYTES ||
          (info.mode & 0o077) !== 0
        )
          return yield* Effect.fail(
            refused("The VM setup host enrollment is not a private file.")(),
          )
        const enrollment = yield* fs
          .readFileString(file)
          .pipe(Effect.flatMap(decode))
        if (!appleVmSetupHostBindsCaller(enrollment.caller, binding))
          return Option.none<AppleVmSetupHostEnrollment>()
        yield* validate(enrollment)
        return Option.some(enrollment)
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof PlaceError || cause instanceof VisorError
            ? placeErrorFromVisor(cause)
            : refused("The VM setup host enrollment is unreadable.")(cause),
        ),
      )
    return { retain, load }
  })

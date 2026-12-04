import { Effect, FileSystem, Option, Path, Schema, type Scope } from "effect"
import type { AppleVirtualizationBrokerSessionApi } from "#apple-virtualization/broker-client"
import { canonicalJson, digestText } from "#apple-virtualization/digest"
import {
  AppleVirtualizationPlaceBindingsSchema,
  makeAppleVirtualizationPlace,
} from "#apple-virtualization/place-lifecycle"
import {
  AppleVirtualizationHelperAttestationService,
  makeAppleVirtualizationHelperAttestationLayer,
} from "#apple-virtualization/helper-attestation"
import type { AppleVirtualizationHelperObservationServiceApi } from "#apple-virtualization/helper-observation"
import {
  type AppleVirtualizationBrokerStartupConfiguration,
  AppleVirtualizationBrokerStartupConfigurationSchema,
} from "#apple-virtualization/helper-protocol"
import { AppleVirtualizationProviderConfigurationSchema } from "#apple-virtualization/provider-configuration"
import * as Crypto from "@outer/utils/crypto"

export const APPLE_PARKED_MACHINE_SCHEMA_VERSION =
  "outer.apple-parked-machine.v1" as const

export const AppleParkedMachineRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literal(APPLE_PARKED_MACHINE_SCHEMA_VERSION),
  configuration: AppleVirtualizationProviderConfigurationSchema,
  startup: AppleVirtualizationBrokerStartupConfigurationSchema,
  bindings: AppleVirtualizationPlaceBindingsSchema,
  helper: Schema.optional(
    Schema.Struct({
      processId: Schema.Int.check(Schema.isGreaterThan(0)),
      controlSocketPath: Schema.NonEmptyString,
      instanceId: Schema.NonEmptyString,
      startupDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      instanceKey: Schema.NonEmptyString,
      taskId: Schema.optional(Schema.NonEmptyString),
      identity: Schema.optional(Schema.NonEmptyString),
      execServerDigest: Schema.optional(Schema.NonEmptyString),
    }),
  ),
})

export type AppleParkedMachineRecord =
  typeof AppleParkedMachineRecordSchema.Type

export const makeAppleParkedMachineLedger = (
  dataRoot: string,
  parkedFolder: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const root = path.join(dataRoot, "native-host-parked", parkedFolder)
    const location = (id: string) =>
      digestText(id).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.map((digest) => path.join(root, `${digest.slice(7)}.json`)),
      )
    const decode = Schema.decodeUnknownEffect(
      Schema.fromJsonString(AppleParkedMachineRecordSchema),
      { onExcessProperty: "error" },
    )
    const record = (id: string, value: AppleParkedMachineRecord) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 })
          const file = yield* location(id)
          const temporary = `${file}.${yield* crypto.randomUUIDv4}.pending`
          yield* Effect.addFinalizer(() =>
            fs.remove(temporary, { force: true }).pipe(Effect.ignore),
          )
          const handle = yield* fs.open(temporary, { flag: "wx", mode: 0o600 })
          yield* handle.writeAll(new TextEncoder().encode(canonicalJson(value)))
          yield* handle.sync
          yield* fs.rename(temporary, file)
        }),
      )
    const forget = (id: string) =>
      location(id).pipe(
        Effect.flatMap((file) => fs.remove(file, { force: true })),
        Effect.ignore,
      )
    const read = (id: string) =>
      Effect.gen(function* () {
        const file = yield* location(id)
        return (yield* fs.exists(file))
          ? yield* fs.readFileString(file).pipe(Effect.flatMap(decode))
          : null
      })
    const drain = Effect.gen(function* () {
      if (!(yield* fs.exists(root))) return []
      const names = yield* fs.readDirectory(root)
      const files = names
        .filter((name) => name.endsWith(".json"))
        .map((name) => path.join(root, name))
      return yield* Effect.forEach(files, (file) =>
        fs.readFileString(file).pipe(
          Effect.flatMap(decode),
          Effect.map((value) => Option.some({ file, value })),
          Effect.catch(() =>
            Effect.logWarning(
              "Apple Virtualization removed a parked VM record it could not read.",
              { file },
            ).pipe(
              Effect.andThen(fs.remove(file, { force: true })),
              Effect.ignore,
              Effect.as(Option.none()),
            ),
          ),
        ),
      ).pipe(Effect.map((entries) => entries.flatMap(Option.toArray)))
    })
    const remove = (file: string) =>
      fs.remove(file, { force: true }).pipe(Effect.ignore)
    return { record, forget, read, drain, remove }
  })

export type AppleParkedMachineLedger = Effect.Success<
  ReturnType<typeof makeAppleParkedMachineLedger>
>

export const releaseRecordedParkedMachines = <
  Recovered,
  Released,
  OpenError,
  StepError,
  R,
>(input: {
  readonly ledger: AppleParkedMachineLedger
  readonly open: (record: AppleParkedMachineRecord) => Effect.Effect<
    {
      readonly recover: Effect.Effect<Recovered, StepError>
      readonly release: Effect.Effect<Released, StepError>
    },
    OpenError,
    R | Scope.Scope
  >
}) =>
  input.ledger.drain.pipe(
    Effect.flatMap((records) =>
      Effect.forEach(
        records.filter(({ value }) => value.helper?.taskId === undefined),
        ({ file, value }) =>
          Effect.scoped(
            input
              .open(value)
              .pipe(
                Effect.flatMap((machine) =>
                  machine.recover.pipe(Effect.andThen(machine.release)),
                ),
              ),
          ).pipe(
            Effect.tap(() => input.ledger.remove(file)),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Apple Virtualization could not release a VM parked before the gateway restarted.",
                cause,
              ),
            ),
          ),
        { discard: true },
      ),
    ),
  )

export const openRecordedParkedMachine =
  <SessionError, SessionRequirements>(input: {
    readonly openSession: (session: {
      readonly helperPath: string
      readonly startupConfiguration: AppleVirtualizationBrokerStartupConfiguration
      readonly controlSocketPath?: string | undefined
      readonly reattachDigest?: string | undefined
    }) => Effect.Effect<
      AppleVirtualizationBrokerSessionApi,
      SessionError,
      SessionRequirements
    >
    readonly observations: AppleVirtualizationHelperObservationServiceApi
  }) =>
  (value: AppleParkedMachineRecord) =>
    Effect.gen(function* () {
      const session = yield* input.openSession({
        helperPath: value.configuration.helperPath,
        startupConfiguration: value.startup,
        ...(value.helper === undefined
          ? {}
          : {
              controlSocketPath: value.helper.controlSocketPath,
              reattachDigest: value.helper.startupDigest,
            }),
      })
      const attestation =
        yield* AppleVirtualizationHelperAttestationService.pipe(
          Effect.provide(
            makeAppleVirtualizationHelperAttestationLayer(
              value.configuration.helperAttestationPolicy,
            ),
          ),
        )
      const observe = input.observations.observe({
        helperPath: value.configuration.helperPath,
      })
      return yield* makeAppleVirtualizationPlace({
        session,
        bindings: value.bindings,
        helperObservation: yield* observe,
        observeHelper: observe,
        attestation,
      })
    })

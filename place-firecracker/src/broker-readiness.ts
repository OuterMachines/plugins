import { Effect, FileSystem, Option, Schema } from "effect"
import { PlaceError, placeError } from "@outer/services/place"
import {
  FIRECRACKER_BROKER_PROTOCOL,
  FirecrackerBrokerLocatorSchema,
  FirecrackerPrivilegedBrokerError,
} from "@outermachines/visor/firecracker/protocol"
import { makeFirecrackerBrokerClient } from "@outermachines/visor/firecracker/client"
import { readFirecrackerInstalledImage } from "@outermachines/visor/firecracker/installed-image"
import {
  OUTER_FIRECRACKER_BROKER,
  OUTER_FIRECRACKER_INSTALL_PATHS,
} from "#firecracker/install-layout"
import { firecrackerBrokerAnswer } from "@outermachines/visor/firecracker/liveness"

const FIRECRACKER_REINSTALL_STEPS =
  "Setting it up again installs this Outer's in its place and keeps the earlier one aside."

export const firecrackerBrokerMismatch = (
  error: FirecrackerPrivilegedBrokerError,
) =>
  error.code === "protocol_version_mismatch" && error.detail !== undefined
    ? Option.some(
        `The Firecracker broker on this computer speaks ${error.detail}, and this Outer speaks ${FIRECRACKER_BROKER_PROTOCOL}. ${FIRECRACKER_REINSTALL_STEPS}`,
      )
    : Option.none<string>()

export const readFirecrackerInstalledImageForOuter = (
  locator: FirecrackerBrokerLocator,
) =>
  readFirecrackerInstalledImage(locator).pipe(
    Effect.mapError((error) =>
      placeError({
        code: "validation_failed",
        message: `${error.message} ${FIRECRACKER_REINSTALL_STEPS}`,
        cause: error,
      }),
    ),
  )

export const FIRECRACKER_LOCATOR_PATH = "/etc/outer-firecracker/locator.json"
const FIRECRACKER_LOCATOR_MAX_BYTES = 16384n
const BROKER_PROTOCOL_ANSWER_DEADLINE = "2 seconds"

export type FirecrackerBrokerLocator = Schema.Schema.Type<
  typeof FirecrackerBrokerLocatorSchema
>

const unavailable = (message: string, cause?: unknown) =>
  placeError({ code: "provider_unavailable", message, cause })

export const notInstalled = {
  ready: false,
  reason: "Firecracker's root helper is not installed on this computer.",
} as const

export const readFirecrackerLocator = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(FIRECRACKER_LOCATOR_PATH)))
    return Option.none<FirecrackerBrokerLocator>()
  const info = yield* fs.stat(FIRECRACKER_LOCATOR_PATH)
  if (
    (yield* fs.realPath(FIRECRACKER_LOCATOR_PATH)) !==
      FIRECRACKER_LOCATOR_PATH ||
    info.type !== "File" ||
    Option.getOrUndefined(info.uid) !== 0 ||
    (info.mode & 0o022) !== 0 ||
    info.size > FIRECRACKER_LOCATOR_MAX_BYTES
  )
    return yield* Effect.fail(
      unavailable(
        "Managed Firecracker locator is not a root-owned bounded file.",
      ),
    )
  const locator = yield* fs
    .readFileString(FIRECRACKER_LOCATOR_PATH)
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(FirecrackerBrokerLocatorSchema),
          { onExcessProperty: "error" },
        ),
      ),
    )
  return Option.some(locator)
}).pipe(
  Effect.mapError((cause) =>
    cause instanceof PlaceError
      ? cause
      : unavailable("Managed Firecracker locator is unreadable.", cause),
  ),
)

const InstalledComputerSchema = Schema.fromJsonString(
  Schema.Struct({ computerId: Schema.String }),
)

const installedComputer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath)))
    return Option.none<string>()
  const info = yield* fs.stat(OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath)
  if (
    (yield* fs.realPath(OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath)) !==
      OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath ||
    info.type !== "File" ||
    Option.getOrUndefined(info.uid) !== 0 ||
    (info.mode & 0o022) !== 0 ||
    info.size > FIRECRACKER_LOCATOR_MAX_BYTES
  )
    return Option.none<string>()
  const record = yield* fs
    .readFileString(OUTER_FIRECRACKER_INSTALL_PATHS.callerRecordPath)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(InstalledComputerSchema)))
  return Option.some(record.computerId)
}).pipe(Effect.orElseSucceed(() => Option.none<string>()))

const brokerProtocolRefusal = (locator: FirecrackerBrokerLocator) =>
  makeFirecrackerBrokerClient(locator).pipe(
    Effect.flatMap((client) => client.request({ operation: "host_check" })),
    Effect.match({
      onFailure: (error) =>
        error instanceof FirecrackerPrivilegedBrokerError
          ? firecrackerBrokerMismatch(error)
          : Option.none<string>(),
      onSuccess: () => Option.none<string>(),
    }),
    Effect.timeoutOrElse({
      duration: BROKER_PROTOCOL_ANSWER_DEADLINE,
      orElse: () => Effect.succeed(Option.none<string>()),
    }),
  )

export const firecrackerProvisionReadiness = (computerId: string) =>
  Effect.gen(function* () {
    const locator = yield* readFirecrackerLocator.pipe(
      Effect.orElseSucceed(() => Option.none<FirecrackerBrokerLocator>()),
    )
    if (Option.isNone(locator)) return notInstalled
    const unusable = yield* readFirecrackerInstalledImageForOuter(
      locator.value,
    ).pipe(
      Effect.match({
        onFailure: (error) => Option.some(error.message),
        onSuccess: () => Option.none<string>(),
      }),
    )
    if (Option.isSome(unusable))
      return { ready: false, reason: unusable.value } as const
    if (locator.value.gatewayUid === process.getuid?.()) {
      const installedFor = yield* installedComputer
      if (Option.isNone(installedFor))
        return {
          ready: false,
          reason: `The Firecracker install on this computer does not say which Outer it was set up for. ${FIRECRACKER_REINSTALL_STEPS}`,
        } as const
      if (installedFor.value !== computerId)
        return {
          ready: false,
          reason: `The Firecracker install on this computer was set up for another Outer of this account (${installedFor.value}). ${FIRECRACKER_REINSTALL_STEPS}`,
        } as const
    }
    const answer = yield* firecrackerBrokerAnswer({
      ...OUTER_FIRECRACKER_BROKER,
      socketPath: locator.value.socketPath,
    })
    if (!answer.answers) return { ready: false, reason: answer.reason } as const
    const otherProtocol = yield* brokerProtocolRefusal(locator.value)
    return Option.isSome(otherProtocol)
      ? ({ ready: false, reason: otherProtocol.value } as const)
      : ({ ready: true } as const)
  })

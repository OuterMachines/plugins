import { Effect, FileSystem, Option, Path, Schema, Semaphore } from "effect"
import {
  VmLeaseSchema,
  type VmLease,
} from "@outermachines/visor/firecracker/lease"

const FIRECRACKER_DRIVER_HELD_FILE = "firecracker-driver-held.json"
const FIRECRACKER_DRIVER_HELD_SCHEMA_VERSION =
  "outer.firecracker-driver-held.v2" as const

const Positive = Schema.Int.check(Schema.isGreaterThan(0))

const TakenDialSchema = Schema.Struct({
  instanceKey: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  taskId: Schema.NonEmptyString,
  identity: Schema.NonEmptyString,
  environmentDigest: Schema.NonEmptyString,
  execServerSha256: Schema.NonEmptyString,
})
export type FirecrackerTakenDial = Schema.Schema.Type<typeof TakenDialSchema>

const TakenPlaceSchema = Schema.Struct({
  placeId: Schema.NonEmptyString,
  generation: Positive,
  fence: Positive,
  lease: VmLeaseSchema,
  dial: Schema.optional(TakenDialSchema),
})
type FirecrackerTakenPlace = Schema.Schema.Type<typeof TakenPlaceSchema>

const HeldRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_DRIVER_HELD_SCHEMA_VERSION),
  gatewayProcessId: Positive,
  taken: Schema.Array(TakenPlaceSchema),
  builds: Schema.Array(Schema.NonEmptyString),
})

const decodeHeldRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(HeldRecordSchema),
  { onExcessProperty: "error" },
)

export const makeFirecrackerHeldRecord = (stateRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(stateRoot, FIRECRACKER_DRIVER_HELD_FILE)
    const gatewayProcessId = process.ppid
    const before = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(decodeHeldRecord), Effect.option)
    const sameGateway =
      Option.isSome(before) &&
      before.value.gatewayProcessId === gatewayProcessId
    const taken = new Map<string, FirecrackerTakenPlace>(
      Option.isSome(before)
        ? before.value.taken
            .filter((place) => sameGateway || place.dial !== undefined)
            .map((place) => [place.placeId, place])
        : [],
    )
    const builds = new Set<string>(
      Option.isSome(before) ? before.value.builds : [],
    )
    const priorTaken = new Map(taken)
    const priorBuilds = [...builds]
    let closing = false
    const gate = yield* Semaphore.make(1)
    const write = gate.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(stateRoot, { recursive: true, mode: 0o700 })
        const staged = `${file}.staged`
        yield* fs.writeFileString(
          staged,
          `${JSON.stringify({
            schemaVersion: FIRECRACKER_DRIVER_HELD_SCHEMA_VERSION,
            gatewayProcessId,
            taken: [...taken.values()],
            builds: [...builds],
          })}\n`,
          { mode: 0o600 },
        )
        yield* fs.rename(staged, file)
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "The Firecracker place driver could not write down which VMs it holds, so a restart of its process may release a Task's VM or keep a VM no Task uses until its lease runs out.",
            cause.message,
          ),
        ),
      ),
    )
    yield* write
    return {
      priorBuilds,
      takenLease: (place: {
        readonly placeId: string
        readonly generation: number
        readonly fence: number
      }): VmLease | undefined => {
        const prior = priorTaken.get(place.placeId)
        return prior !== undefined &&
          prior.generation === place.generation &&
          prior.fence === place.fence
          ? prior.lease
          : undefined
      },
      keptDial: (place: {
        readonly placeId: string
        readonly generation: number
        readonly fence: number
      }) => {
        const prior = priorTaken.get(place.placeId)
        return prior !== undefined &&
          prior.generation === place.generation &&
          prior.fence === place.fence
          ? prior.dial
          : undefined
      },
      take: (place: FirecrackerTakenPlace) =>
        Effect.suspend(() => {
          taken.set(place.placeId, {
            placeId: place.placeId,
            generation: place.generation,
            fence: place.fence,
            lease: place.lease,
            ...(place.dial === undefined ? {} : { dial: place.dial }),
          })
          return write
        }),
      forget: (placeId: string) =>
        Effect.suspend(() => (taken.delete(placeId) ? write : Effect.void)),
      forgetUnlisted: (listed: ReadonlySet<string>) =>
        Effect.suspend(() => {
          const gone = [...priorTaken.keys()].filter(
            (placeId) =>
              !listed.has(placeId) &&
              taken.get(placeId) === priorTaken.get(placeId),
          )
          for (const placeId of gone) taken.delete(placeId)
          return gone.length === 0 ? Effect.void : write
        }),
      buildBegun: (buildId: string) =>
        Effect.suspend(() => {
          if (closing) return Effect.succeed(false)
          builds.add(buildId)
          return write.pipe(Effect.as(true))
        }),
      closeBuilds: Effect.sync(() => {
        closing = true
      }),
      openBuilds: Effect.sync(() => [...builds]),
      buildEnded: (buildId: string) =>
        Effect.suspend(() => (builds.delete(buildId) ? write : Effect.void)),
    }
  })

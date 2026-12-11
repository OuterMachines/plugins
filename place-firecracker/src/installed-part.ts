import {
  Cause,
  Effect,
  FileSystem,
  Option,
  Path,
  Ref,
  type Schema,
} from "effect"
import type { PlaceInstalledPart } from "@outer/services/place"
import type { FirecrackerBrokerLocatorSchema } from "@outermachines/visor/firecracker/protocol"
import {
  FIRECRACKER_PART_ABSENT,
  type FirecrackerShippedParts,
  readFirecrackerShippedParts,
} from "#firecracker/release-server-bundle"
import * as Crypto from "@outer/utils/crypto"
import { FIRECRACKER_NETWORK_PROGRAM } from "@outermachines/visor/firecracker/egress-route"
import {
  countFirecrackerCells,
  countFirecrackerCellsWithProcesses,
} from "@outermachines/visor/firecracker/running-cells"
import { FIRECRACKER_BROKER_REQUEST_DEFAULTS } from "#firecracker/install-layout"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_WHEN_IDLE_FLAG = "--when-idle"
const SHIPPED_PARTS_DEADLINE = "30 seconds"

const fileDigest = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const crypto = yield* Crypto.Crypto
    const bytes = yield* fs.readFile(file)
    return `sha256:${Hex.encode(yield* crypto.digest("SHA-256", bytes))}`
  })

type FirecrackerBrokerLocator = Schema.Schema.Type<
  typeof FirecrackerBrokerLocatorSchema
>

type FirecrackerInstalledDigests = {
  readonly releaseRoot: string
  readonly digests: FirecrackerShippedParts
}

const partNames = {
  broker: "broker",
  worker: "worker",
  network: "network program",
  imageManifest: "guest image",
} as const satisfies Record<keyof FirecrackerShippedParts, string>

const shippedParts: ReadonlyArray<keyof FirecrackerShippedParts> = [
  "broker",
  "worker",
  "network",
  "imageManifest",
]

const listed = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

export const makeFirecrackerInstalledPart = (input: {
  readonly locator: Effect.Effect<Option.Option<FirecrackerBrokerLocator>>
  readonly architecture: "arm64" | "x64"
}) =>
  Effect.gen(function* () {
    const known = yield* Ref.make(Option.none<FirecrackerInstalledDigests>())
    const installedDigests = (locator: FirecrackerBrokerLocator) =>
      Effect.gen(function* () {
        const cached = yield* Ref.get(known)
        if (
          Option.isSome(cached) &&
          cached.value.releaseRoot === locator.releaseRoot
        )
          return cached.value.digests
        const path = yield* Path.Path
        const digests: FirecrackerShippedParts = {
          broker: yield* fileDigest(path.join(locator.releaseRoot, "broker")),
          worker: yield* fileDigest(path.join(locator.releaseRoot, "worker")),
          network: yield* fileDigest(
            path.join(locator.releaseRoot, FIRECRACKER_NETWORK_PROGRAM),
          ).pipe(Effect.orElseSucceed(() => FIRECRACKER_PART_ABSENT)),
          imageManifest: locator.imageManifestSha256,
        }
        yield* Ref.set(
          known,
          Option.some({ releaseRoot: locator.releaseRoot, digests }),
        )
        return digests
      })
    return (request: {
      readonly packFeed: string
    }): Effect.Effect<
      PlaceInstalledPart,
      never,
      FileSystem.FileSystem | Path.Path | Crypto.Crypto
    > =>
      Effect.gen(function* () {
        const locator = yield* input.locator
        if (Option.isNone(locator)) return { kind: "unknown" } as const
        const installed = yield* installedDigests(locator.value)
        const shipped = yield* readFirecrackerShippedParts({
          packFeed: request.packFeed,
          architecture: input.architecture,
        }).pipe(Effect.timeout(SHIPPED_PARTS_DEADLINE))
        const differing = shippedParts.filter(
          (part) => installed[part] !== shipped[part],
        )
        if (differing.length === 0)
          return {
            kind: "current",
            sentence:
              "Its root helper and guest image are the ones this computer's Outer ships.",
          } as const
        return {
          kind: "differs",
          sentence: `Its ${listed(differing.map((part) => partNames[part]))} ${differing.length === 1 ? "is" : "are"} not the one${differing.length === 1 ? "" : "s"} this computer's Outer ships.`,
          running: yield* countFirecrackerCells(
            FIRECRACKER_BROKER_REQUEST_DEFAULTS.cgroupRoot,
            true,
          ).pipe(
            Effect.catch(() =>
              countFirecrackerCellsWithProcesses(
                FIRECRACKER_BROKER_REQUEST_DEFAULTS.cgroupRoot,
              ),
            ),
          ),
        } as const
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logDebug(
                "Whether Firecracker's root helper is the one this Outer ships could not be read.",
                cause,
              ).pipe(Effect.as({ kind: "unknown" } as const)),
        ),
      )
  })

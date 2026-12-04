import { Effect, FileSystem, Option, Path, Ref, type Schema } from "effect"
import type { PlaceInstalledPart } from "@outer/services/place"
import type { FirecrackerBrokerLocatorSchema } from "#firecracker/privileged-broker-protocol"
import {
  FIRECRACKER_PART_ABSENT,
  type FirecrackerShippedParts,
  readFirecrackerShippedParts,
} from "#firecracker/release-server-bundle"
import * as Crypto from "@outer/utils/crypto"
import { FIRECRACKER_NETWORK_PROGRAM } from "#firecracker/egress-route"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_CELL_CGROUP_ROOT = "/sys/fs/cgroup/outer-firecracker"
export const FIRECRACKER_WHEN_IDLE_FLAG = "--when-idle"
export const FIRECRACKER_CELLS_RUNNING_CODE = "cells_running"
const SHIPPED_PARTS_DEADLINE = "30 seconds"

const populated = (events: string) =>
  events.split("\n").some((line) => line.trim() === "populated 1")

const countPopulatedCells = (cgroupRoot: string, everyCellRead: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fs.exists(cgroupRoot))) return 0
    const names = yield* fs.readDirectory(cgroupRoot)
    const running = yield* Effect.forEach(names, (name) => {
      const cellPopulated = Effect.gen(function* () {
        const cell = path.join(cgroupRoot, name)
        if ((yield* fs.stat(cell)).type !== "Directory") return false
        const events = path.join(cell, "cgroup.events")
        if (!everyCellRead && !(yield* fs.exists(events))) return false
        return populated(yield* fs.readFileString(events))
      })
      return everyCellRead
        ? cellPopulated
        : cellPopulated.pipe(Effect.orElseSucceed(() => false))
    })
    return running.filter(Boolean).length
  })

export const countRunningFirecrackerCells = (cgroupRoot: string) =>
  countPopulatedCells(cgroupRoot, false)

const CGROUP_MOUNT = "/sys/fs/cgroup"
const PROCESS_ROOT = "/proc"

const cellOfProcess = (cgroups: string, cellsPath: string) =>
  cgroups
    .split("\n")
    .filter((line) => line.startsWith("0::"))
    .map((line) => line.slice("0::".length))
    .filter((group) => group.startsWith(`${cellsPath}/`))
    .map((group) => group.slice(cellsPath.length + 1).split("/")[0] ?? "")
    .find((cell) => cell.length > 0)

const countFirecrackerCellsWithProcesses = (cgroupRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const cellsPath = `/${path.relative(CGROUP_MOUNT, cgroupRoot)}`
    const processes = (yield* fs.readDirectory(PROCESS_ROOT)).filter((name) =>
      /^\d+$/u.test(name),
    )
    const cells = yield* Effect.forEach(processes, (pid) =>
      fs.readFileString(path.join(PROCESS_ROOT, pid, "cgroup")).pipe(
        Effect.map((cgroups) => cellOfProcess(cgroups, cellsPath)),
        Effect.orElseSucceed(() => undefined),
      ),
    )
    return new Set(cells.filter((cell) => cell !== undefined)).size
  })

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

const runningWords = (count: number) =>
  count === 1
    ? "1 Firecracker VM is running on this computer"
    : `${count} Firecracker VMs are running on this computer`

export const firecrackerRunningRefusal = (count: number) =>
  `${runningWords(count)}, so its root helper is not replaced now.`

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
          running: yield* countPopulatedCells(
            FIRECRACKER_CELL_CGROUP_ROOT,
            true,
          ).pipe(
            Effect.catch(() =>
              countFirecrackerCellsWithProcesses(FIRECRACKER_CELL_CGROUP_ROOT),
            ),
          ),
        } as const
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(
            "Whether Firecracker's root helper is the one this Outer ships could not be read.",
            cause,
          ).pipe(Effect.as({ kind: "unknown" } as const)),
        ),
      )
  })

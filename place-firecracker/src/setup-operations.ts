import {
  runExecScript,
  type ExecScriptAttach,
  type ExecScriptRequest,
} from "@outer/exec-server"
import type { ExecFenceMetadata } from "@outer/exec-server/protocol"
import { Clock, Data, Effect, Ref, Schedule, Schema } from "effect"
import type { FirecrackerCellTarget } from "#firecracker/host-broker"
import {
  FIRECRACKER_BROKER_REQUEST_LIFETIME_MS,
  FirecrackerPrivilegedBrokerError,
  type FirecrackerBootFailure,
  type FirecrackerBrokerRequest,
  type FirecrackerLaunchSetup,
} from "#firecracker/privileged-broker-protocol"
import {
  FirecrackerSetupSnapshotSpaceError,
  type FirecrackerSetupSnapshotStore,
} from "#firecracker/setup-snapshot-store"
import {
  namedFirecrackerOuterFiles,
  type FirecrackerOuterFiles,
} from "#firecracker/outer-drive-store"

const FIRECRACKER_BOOT_SECTION_TIMEOUT_MS = 300_000
const FIRECRACKER_BOOT_DEADLINE_MARGIN_MS = 5_000
const FIRECRACKER_SETUP_BUILD_REAP_INTERVAL = "30 seconds"

export class FirecrackerBootSectionFailed extends Data.TaggedError(
  "FirecrackerBootSectionFailed",
)<{
  readonly message: string
  readonly failure: FirecrackerBootFailure
}> {}

type FirecrackerSetupOperation = Extract<
  FirecrackerBrokerRequest["operation"],
  {
    readonly operation:
      | "setup_snapshot"
      | "setup_begin"
      | "setup_commit"
      | "setup_abort"
  }
>

export const isFirecrackerSetupOperation = (
  operation: FirecrackerBrokerRequest["operation"],
): operation is FirecrackerSetupOperation =>
  operation.operation === "setup_snapshot" ||
  operation.operation === "setup_begin" ||
  operation.operation === "setup_commit" ||
  operation.operation === "setup_abort"

type FirecrackerSetupCell = {
  readonly target: FirecrackerCellTarget
  readonly execFence: ExecFenceMetadata
  readonly vmProcessId?: number | undefined
  readonly release: Effect.Effect<void>
}

const refused = (code: string, message?: string) =>
  new FirecrackerPrivilegedBrokerError({
    code,
    message: message ?? "Privileged Firecracker setup operation was refused.",
  })

export const makeFirecrackerSetupOperations = <EB, EP>(input: {
  readonly store: FirecrackerSetupSnapshotStore
  readonly boot: (
    buildId: string,
    prebuild: boolean,
    outerFiles: FirecrackerOuterFiles,
  ) => Effect.Effect<FirecrackerSetupCell, EB>
  readonly pause: (target: FirecrackerCellTarget) => Effect.Effect<void, EP>
  readonly privateDisk: (target: FirecrackerCellTarget) => string
}) =>
  Effect.gen(function* () {
    const builds = yield* Ref.make(
      new Map<
        string,
        {
          readonly cell: FirecrackerSetupCell | null
          readonly deadlineEpochMs: number
          readonly givesWay: boolean
          readonly gaveWay: boolean
        }
      >(),
    )
    const build = (buildId: string) =>
      Ref.get(builds).pipe(
        Effect.flatMap((current) => {
          const found = current.get(buildId)
          return found === undefined || found.cell === null
            ? Effect.fail(refused("setup_build_unknown"))
            : Effect.succeed({ cell: found.cell })
        }),
      )
    const end = (buildId: string) =>
      Effect.gen(function* () {
        const found = yield* Ref.modify(builds, (current) => {
          const next = new Map(current)
          next.delete(buildId)
          return [current.get(buildId)?.cell, next] as const
        })
        if (found !== undefined && found !== null) yield* found.release
      })
    const reapExpired = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      for (const [buildId, found] of yield* Ref.get(builds))
        if (found.deadlineEpochMs <= now) yield* end(buildId)
    })
    const giveWay = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const oldest = yield* Ref.modify(builds, (current) => {
        for (const [buildId, found] of current)
          if (found.givesWay && found.cell !== null)
            return [
              { buildId, cell: found.cell },
              new Map(current).set(buildId, {
                cell: null,
                deadlineEpochMs: now + FIRECRACKER_BROKER_REQUEST_LIFETIME_MS,
                givesWay: false,
                gaveWay: true,
              }),
            ] as const
        return [undefined, current] as const
      })
      if (oldest === undefined) return false
      yield* Effect.logInfo(
        `The VM setup prebuild ${oldest.buildId} gave way so that another VM could open.`,
      )
      yield* oldest.cell.release
      return true
    })
    yield* Effect.forkScoped(
      reapExpired.pipe(
        Effect.repeat(Schedule.spaced(FIRECRACKER_SETUP_BUILD_REAP_INTERVAL)),
      ),
    )
    const summary = (entry: {
      readonly key: string
      readonly planDigest: string
      readonly createdAtEpochMs: number
      readonly harnessInstalls: ReadonlyArray<Schema.Json>
    }) => ({
      snapshotRef: entry.key,
      planDigest: entry.planDigest,
      createdAtEpochMs: entry.createdAtEpochMs,
      harnessInstalls: entry.harnessInstalls,
    })
    const execute = (operation: FirecrackerSetupOperation) =>
      Effect.gen(function* () {
        yield* reapExpired
        switch (operation.operation) {
          case "setup_snapshot": {
            const entry = yield* input.store.status(operation.key)
            return { snapshot: entry === null ? null : summary(entry) }
          }
          case "setup_begin": {
            const prior = (yield* Ref.get(builds)).get(operation.buildId)
            if (prior !== undefined)
              return yield* Effect.fail(
                prior.cell === null
                  ? refused(
                      "setup_build_aborted",
                      "The Gateway aborted this VM setup build before its VM booted.",
                    )
                  : refused("setup_build_replay"),
              )
            if (operation.deadlineEpochMs <= (yield* Clock.currentTimeMillis))
              return yield* Effect.fail(refused("setup_build_deadline"))
            const { cell, registered } = yield* Effect.uninterruptibleMask(
              (restore) =>
                Effect.gen(function* () {
                  const booted = yield* restore(
                    input.boot(
                      operation.buildId,
                      operation.prebuild,
                      namedFirecrackerOuterFiles(operation),
                    ),
                  )
                  const added = yield* Ref.modify(builds, (current) =>
                    current.has(operation.buildId)
                      ? ([false, current] as const)
                      : ([
                          true,
                          new Map(current).set(operation.buildId, {
                            cell: booted,
                            deadlineEpochMs: operation.deadlineEpochMs,
                            givesWay: operation.prebuild,
                            gaveWay: false,
                          }),
                        ] as const),
                  )
                  if (!added) yield* booted.release
                  return { cell: booted, registered: added }
                }),
            )
            if (!registered)
              return yield* Effect.fail(
                refused(
                  "setup_build_aborted",
                  "The Gateway aborted this VM setup build while its VM booted.",
                ),
              )
            return {
              buildId: operation.buildId,
              leaseId: cell.execFence.leaseId,
              epoch: cell.execFence.epoch,
              execFence: cell.execFence,
              ...(cell.vmProcessId === undefined
                ? {}
                : { vmProcessId: cell.vmProcessId }),
            }
          }
          case "setup_commit": {
            const { cell } = yield* build(operation.buildId)
            yield* Ref.update(builds, (current) => {
              const found = current.get(operation.buildId)
              return found === undefined
                ? current
                : new Map(current).set(operation.buildId, {
                    ...found,
                    givesWay: false,
                  })
            })
            return yield* Effect.gen(function* () {
              yield* input.pause(cell.target)
              const entry = yield* input.store
                .publish({
                  key: operation.key,
                  ownerPrincipalRef: operation.ownerPrincipalRef,
                  planDigest: operation.planDigest,
                  harnessInstalls: operation.harnessInstalls,
                  sourceDisk: input.privateDisk(cell.target),
                })
                .pipe(
                  Effect.mapError((cause) =>
                    cause instanceof FirecrackerSetupSnapshotSpaceError
                      ? refused("setup_snapshot_space", cause.message)
                      : refused(
                          "setup_snapshot_publish",
                          "The VM setup snapshot could not be saved.",
                        ),
                  ),
                )
              return summary(entry)
            }).pipe(Effect.ensuring(end(operation.buildId)))
          }
          case "setup_abort": {
            const now = yield* Clock.currentTimeMillis
            const { booted, gaveWay } = yield* Ref.modify(builds, (current) => {
              const prior = current.get(operation.buildId)
              const cell = prior?.cell ?? null
              const gaveWay = prior?.gaveWay === true
              const next = new Map(current)
              if (cell === null)
                next.set(operation.buildId, {
                  cell: null,
                  deadlineEpochMs: now + FIRECRACKER_BROKER_REQUEST_LIFETIME_MS,
                  givesWay: false,
                  gaveWay,
                })
              else next.delete(operation.buildId)
              return [{ booted: cell, gaveWay }, next] as const
            })
            if (booted !== null) yield* booted.release
            return { aborted: true, gaveWay }
          }
        }
        return operation satisfies never
      })
    const withLaunchDisk = <A, E, R>(
      setup: FirecrackerLaunchSetup | undefined,
      use: (
        disk: { readonly path: string; readonly sha256: string } | null,
      ) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const key = setup?.snapshotKey ?? null
        if (key === null) return yield* use(null)
        return yield* input.store.using(
          key,
          Effect.gen(function* () {
            const taken = yield* input.store.take(key)
            if (taken === null)
              return yield* Effect.fail(
                refused(
                  "setup_snapshot_missing",
                  "The Space's VM setup snapshot is gone; run setup again.",
                ),
              )
            return yield* use({
              path: taken.diskPath,
              sha256: taken.entry.disk.sha256,
            })
          }),
        )
      })
    return {
      execute,
      withLaunchDisk,
      giveWay,
    }
  })

export const runFirecrackerBootSections = <E>(input: {
  readonly sections: FirecrackerLaunchSetup["bootSections"]
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly processIdPrefix: string
  readonly deadlineEpochMs: number
  readonly exchange: (
    request: ExecScriptRequest,
  ) => Effect.Effect<Schema.Json, E>
  readonly attach: ExecScriptAttach
}) =>
  Effect.forEach(
    input.sections,
    (section, index) =>
      Effect.gen(function* () {
        const remaining =
          input.deadlineEpochMs -
          2 * FIRECRACKER_BOOT_DEADLINE_MARGIN_MS -
          (yield* Clock.currentTimeMillis)
        const outcome = yield* runExecScript({
          fence: input.fence,
          processId: `${input.processIdPrefix}:${String(index)}`,
          script: section.script,
          timeoutMs: Math.max(
            1,
            Math.min(FIRECRACKER_BOOT_SECTION_TIMEOUT_MS, remaining),
          ),
          hostGraceMs: FIRECRACKER_BOOT_DEADLINE_MARGIN_MS,
          exchange: input.exchange,
          attach: input.attach,
          onOutput: () => Effect.void,
        })
        if (!outcome.timedOut && outcome.exitCode === 0) return
        yield* new FirecrackerBootSectionFailed({
          message: `vm_boot_failed: boot section ${section.label} ${outcome.timedOut ? "timed out" : `exited with ${String(outcome.exitCode)}`}.`,
          failure: {
            label: section.label,
            exitCode: outcome.timedOut ? null : outcome.exitCode,
            timedOut: outcome.timedOut,
          },
        })
      }),
    { discard: true },
  )

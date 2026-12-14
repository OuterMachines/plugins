import { Effect, Option, Result, Schema, Scope } from "effect"
import {
  type MachineSaveRoom,
  machineSaveRoomNote,
} from "@outer/services/place"
import {
  type RuntimeExecutableTargetArtifact,
  RuntimeExecutableTargetArtifactSchema,
} from "@outer/services/runtime-executable"
import {
  VmSetupHarnessInstallListSchema,
  type VmSetupHarnessInstall,
} from "@outer/gate/contracts/vm-setup"
import type {
  AppleVirtualizationMachineState,
  AppleVirtualizationPackCacheDisk,
} from "@outermachines/visor/apple/protocol"
import {
  AppleVirtualizationPackCacheError,
  type AppleVirtualizationMachineSaveEntry as AppleSnapshotMachineSaveEntry,
  type AppleVirtualizationMachineSaveIdentity,
  type AppleVirtualizationPackCacheIdentity,
  type AppleVirtualizationPackCacheReserve,
  type AppleSnapshotAnnotations,
  makeAppleVirtualizationPackCache as makeAppleSnapshots,
} from "@outermachines/visor/apple/snapshots"

export {
  APPLE_VIRTUALIZATION_MACHINE_SAVE_FREE_FLOOR_BYTES,
  APPLE_VIRTUALIZATION_SEAL_TIMEOUT_MS,
  AppleVirtualizationPackCacheError,
  type AppleVirtualizationMachineSaveIdentity,
  type AppleVirtualizationPackCacheIdentity,
  type AppleVirtualizationSetupSnapshotKey,
  appleVirtualizationMachineSaveRef,
  awaitAppleVirtualizationSeal,
} from "@outermachines/visor/apple/snapshots"

const SetupAnnotationsSchema = Schema.Struct({
  runtimeExecutable: RuntimeExecutableTargetArtifactSchema,
  harnessInstalls: Schema.optional(VmSetupHarnessInstallListSchema),
})

const MachineAnnotationsSchema = Schema.Struct({
  harnessInstalls: VmSetupHarnessInstallListSchema,
})

const decodeSetupAnnotations = Schema.decodeUnknownResult(
  SetupAnnotationsSchema,
)
const decodeMachineAnnotations = Schema.decodeUnknownResult(
  MachineAnnotationsSchema,
)
const encodeSetupAnnotations = Schema.encodeEffect(SetupAnnotationsSchema)
const encodeMachineAnnotations = Schema.encodeEffect(MachineAnnotationsSchema)

const annotationsUnreadable = () =>
  new AppleVirtualizationPackCacheError({
    message: "The runtime pack cache entry's Outer annotations do not encode.",
  })

export type AppleVirtualizationPackCacheHit = {
  readonly cacheRef: string
  readonly runtimeExecutable: RuntimeExecutableTargetArtifact
  readonly diskStateDigest: string
  readonly diskBytes: number
  readonly createdAtEpochMs: number
  readonly epoch: number
  readonly harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>
}

export type AppleVirtualizationMachineSaveEntry = Omit<
  AppleSnapshotMachineSaveEntry,
  "annotations"
> & {
  readonly harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>
}

export type AppleVirtualizationMachineSave =
  | { readonly _tag: "none" }
  | { readonly _tag: "unusable"; readonly message: string }
  | {
      readonly _tag: "saved"
      readonly entry: AppleVirtualizationMachineSaveEntry
    }

export interface AppleVirtualizationPackCacheApi {
  readonly root: string
  readonly ref: (
    identity: AppleVirtualizationPackCacheIdentity,
  ) => Effect.Effect<string, AppleVirtualizationPackCacheError>
  readonly resolve: (
    identity: AppleVirtualizationPackCacheIdentity,
  ) => Effect.Effect<
    Option.Option<AppleVirtualizationPackCacheHit>,
    AppleVirtualizationPackCacheError,
    Scope.Scope
  >
  readonly stage: (
    requiredBytes: number,
    reserve: AppleVirtualizationPackCacheReserve,
  ) => Effect.Effect<string, AppleVirtualizationPackCacheError>
  readonly tryBeginMachineSave: (
    identity: AppleVirtualizationMachineSaveIdentity,
  ) => Effect.Effect<
    Option.Option<Effect.Effect<void>>,
    AppleVirtualizationPackCacheError
  >
  readonly resolveMachine: (
    identity: AppleVirtualizationMachineSaveIdentity,
    options?: { readonly awaitSavingMs?: number },
  ) => Effect.Effect<
    AppleVirtualizationMachineSave,
    AppleVirtualizationPackCacheError,
    Scope.Scope
  >
  readonly publishMachine: (input: {
    readonly identity: AppleVirtualizationMachineSaveIdentity
    readonly stagingRef: string
    readonly disk: AppleVirtualizationPackCacheDisk
    readonly machineState: AppleVirtualizationMachineState
    readonly leaseId: string
    readonly epoch: number
    readonly harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>
  }) => Effect.Effect<boolean, AppleVirtualizationPackCacheError>
  readonly publish: (input: {
    readonly identity: AppleVirtualizationPackCacheIdentity
    readonly runtimeExecutable: RuntimeExecutableTargetArtifact
    readonly stagingRef: string
    readonly disk: AppleVirtualizationPackCacheDisk
    readonly epoch: number
    readonly harnessInstalls?: ReadonlyArray<VmSetupHarnessInstall>
    readonly replacing?: { readonly createdAtEpochMs: number }
  }) => Effect.Effect<
    Option.Option<AppleVirtualizationPackCacheHit>,
    AppleVirtualizationPackCacheError
  >
  readonly peek: (ref: string) => Effect.Effect<
    Option.Option<{
      readonly createdAtEpochMs: number
      readonly runtimeExecutable: RuntimeExecutableTargetArtifact | undefined
    }>,
    AppleVirtualizationPackCacheError
  >
  readonly discard: (
    ref: string,
  ) => Effect.Effect<void, AppleVirtualizationPackCacheError>
}

const outerHit = (hit: {
  readonly cacheRef: string
  readonly diskStateDigest: string
  readonly diskBytes: number
  readonly createdAtEpochMs: number
  readonly epoch: number
  readonly annotations: AppleSnapshotAnnotations
}): Option.Option<AppleVirtualizationPackCacheHit> => {
  const annotations = decodeSetupAnnotations(hit.annotations)
  return Result.isFailure(annotations)
    ? Option.none()
    : Option.some({
        cacheRef: hit.cacheRef,
        runtimeExecutable: annotations.success.runtimeExecutable,
        diskStateDigest: hit.diskStateDigest,
        diskBytes: hit.diskBytes,
        createdAtEpochMs: hit.createdAtEpochMs,
        epoch: hit.epoch,
        harnessInstalls: annotations.success.harnessInstalls ?? [],
      })
}

export const makeAppleVirtualizationPackCache = (input: {
  readonly privateStateRoot: string
  readonly freeSpaceFloorBytes?: number
  readonly machineSaveRoom?: MachineSaveRoom
}) =>
  Effect.gen(function* () {
    const room = input.machineSaveRoom
    const snapshots = yield* makeAppleSnapshots({
      privateStateRoot: input.privateStateRoot,
      freeSpaceFloorBytes: input.freeSpaceFloorBytes,
      machineSaveRoom:
        room === undefined
          ? undefined
          : {
              refused: (numbers) => room.refused(machineSaveRoomNote(numbers)),
              found: room.found,
            },
    })
    const api: AppleVirtualizationPackCacheApi = {
      root: snapshots.root,
      ref: snapshots.ref,
      stage: snapshots.stage,
      tryBeginMachineSave: snapshots.tryBeginMachineSave,
      discard: snapshots.discard,
      resolve: (identity) =>
        snapshots
          .resolve(identity)
          .pipe(Effect.map((found) => Option.flatMap(found, outerHit))),
      resolveMachine: (identity, options) =>
        snapshots.resolveMachine(identity, options).pipe(
          Effect.map((save): AppleVirtualizationMachineSave => {
            if (save._tag !== "saved") return save
            const { annotations, ...entry } = save.entry
            const decoded = decodeMachineAnnotations(annotations)
            return Result.isFailure(decoded)
              ? {
                  _tag: "unusable",
                  message:
                    "The machine save does not record the harness installs it holds.",
                }
              : {
                  _tag: "saved",
                  entry: {
                    ...entry,
                    harnessInstalls: decoded.success.harnessInstalls,
                  },
                }
          }),
        ),
      publishMachine: ({ harnessInstalls, ...rest }) =>
        encodeMachineAnnotations({
          harnessInstalls: [...harnessInstalls],
        }).pipe(
          Effect.mapError(annotationsUnreadable),
          Effect.flatMap((annotations) =>
            snapshots.publishMachine({ ...rest, annotations }),
          ),
        ),
      publish: ({ runtimeExecutable, harnessInstalls, ...rest }) =>
        encodeSetupAnnotations({
          runtimeExecutable,
          ...(harnessInstalls === undefined || harnessInstalls.length === 0
            ? {}
            : { harnessInstalls: [...harnessInstalls] }),
        }).pipe(
          Effect.mapError(annotationsUnreadable),
          Effect.flatMap((annotations) =>
            snapshots.publish({ ...rest, annotations }),
          ),
          Effect.map((published) => Option.flatMap(published, outerHit)),
        ),
      peek: (ref) =>
        snapshots.peek(ref).pipe(
          Effect.map(
            Option.map((found) => {
              const annotations =
                found.annotations === undefined
                  ? undefined
                  : decodeSetupAnnotations(found.annotations)
              return {
                createdAtEpochMs: found.createdAtEpochMs,
                runtimeExecutable:
                  annotations !== undefined && Result.isSuccess(annotations)
                    ? annotations.success.runtimeExecutable
                    : undefined,
              }
            }),
          ),
        ),
    }
    return api
  })

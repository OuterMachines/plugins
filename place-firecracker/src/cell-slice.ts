import {
  PlacePositiveIntegerSchema,
  PlaceRefSchema,
} from "@outer/place-kernel/primitives"
import { Context, Effect, Layer, Schema } from "effect"
import { strictBoundaryDecodeOptions } from "#firecracker/schema-boundary"

const CELL_VMM_MEMORY_HEADROOM_BYTES = 268_435_456

export const cellMemoryCeilingBytes = (guestMemoryBytes: number) =>
  guestMemoryBytes + CELL_VMM_MEMORY_HEADROOM_BYTES

export const CellResourceCeilingSchema = Schema.Struct({
  cpuQuotaMicros: PlacePositiveIntegerSchema,
  cpuPeriodMicros: PlacePositiveIntegerSchema,
  memoryMaxBytes: PlacePositiveIntegerSchema,
  processMax: PlacePositiveIntegerSchema,
})

export type CellResourceCeiling = Schema.Schema.Type<
  typeof CellResourceCeilingSchema
>

export const CellSlicePlanSchema = Schema.Struct({
  sliceRef: PlaceRefSchema,
  cgroupTopology: Schema.Literal("vm_cgroup"),
  ceiling: CellResourceCeilingSchema,
  fence: Schema.Struct({
    target: Schema.Literal("whole_slice"),
    action: Schema.Literal("kill"),
  }),
})

type CellSlicePlan = Schema.Schema.Type<typeof CellSlicePlanSchema>

const CellSlicePlanRequestSchema = Schema.Struct({
  sliceRef: PlaceRefSchema,
  ceiling: CellResourceCeilingSchema,
})

type CellSliceBoundaryValue = Schema.Schema.Type<typeof Schema.Unknown>

class CellSlicePlanError extends Schema.TaggedError<CellSlicePlanError>()(
  "CellSlicePlanError",
  {
    code: Schema.Literal("slice_topology_invalid"),
    message: Schema.String,
  },
) {}

const slicePlanError = (message: string) =>
  new CellSlicePlanError({
    code: "slice_topology_invalid",
    message,
  })

export const makeCellSlicePlan = (
  boundaryValue: CellSliceBoundaryValue,
): Effect.Effect<CellSlicePlan, CellSlicePlanError> =>
  Schema.decodeUnknownEffect(
    CellSlicePlanRequestSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue).pipe(
    Effect.mapError(() => slicePlanError("Cell-slice request was refused.")),
    Effect.flatMap((request) =>
      Schema.decodeUnknownEffect(
        CellSlicePlanSchema,
        strictBoundaryDecodeOptions,
      )({
        sliceRef: request.sliceRef,
        cgroupTopology: "vm_cgroup",
        ceiling: request.ceiling,
        fence: {
          target: "whole_slice",
          action: "kill",
        },
      }).pipe(
        Effect.mapError(() =>
          slicePlanError("Cell-slice topology was refused."),
        ),
      ),
    ),
  )

interface CellSlicePlannerApi {
  readonly plan: (
    boundaryValue: CellSliceBoundaryValue,
  ) => Effect.Effect<CellSlicePlan, CellSlicePlanError>
}

export class CellSlicePlanner extends Context.Service<
  CellSlicePlanner,
  CellSlicePlannerApi
>()("@outer/plugin-place-firecracker/CellSlicePlanner") {}

export const CellSlicePlannerLive = Layer.succeed(CellSlicePlanner, {
  plan: makeCellSlicePlan,
})

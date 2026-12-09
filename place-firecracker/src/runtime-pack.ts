import { RefSchema } from "@outermachines/visor/shared/primitives"
import {
  FirecrackerArtifactPackSchema,
  type FirecrackerArtifactPack,
} from "@outermachines/visor/firecracker/artifact-pack"
import { strictBoundaryDecodeOptions } from "@outermachines/visor/firecracker/schema-boundary"
import { Effect, Schema } from "effect"

export const FIRECRACKER_RUNTIME_PACK_ID = "outer.firecracker.linux-guest"

export const FirecrackerRuntimePackBindingSchema = FirecrackerArtifactPackSchema
export type FirecrackerRuntimePackBinding = FirecrackerArtifactPack

const SemanticVersionSchema = Schema.String.check(
  Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u),
)

export const FirecrackerRuntimePackAvailabilitySchema = Schema.Struct({
  packId: RefSchema,
  version: Schema.NullOr(SemanticVersionSchema),
  mode: Schema.NullOr(Schema.Literals(["managed", "ambient"])),
  state: Schema.Literals([
    "available",
    "acquisition_required",
    "acquiring",
    "manual_install_required",
    "offline",
    "unavailable",
    "corrupt",
    "incompatible",
    "unwitnessable",
    "revoked",
  ]),
}).check(
  Schema.makeFilter((availability) =>
    availability.state !== "available" ||
    (availability.version !== null && availability.mode !== null)
      ? undefined
      : "Available runtime packs require an exact version and resolution mode.",
  ),
)

export type FirecrackerRuntimePackAvailability = Schema.Schema.Type<
  typeof FirecrackerRuntimePackAvailabilitySchema
>

const FirecrackerRuntimePackSupplyRequestSchema = Schema.Struct({
  binding: FirecrackerRuntimePackBindingSchema,
  availability: FirecrackerRuntimePackAvailabilitySchema,
})

export class FirecrackerRuntimePackError extends Schema.TaggedError<FirecrackerRuntimePackError>()(
  "FirecrackerRuntimePackError",
  {
    code: Schema.Literals([
      "schema_refused",
      "pack_mismatch",
      "pack_unavailable",
      "pack_version_mismatch",
      "pack_mode_unsupported",
    ]),
    message: Schema.String,
  },
) {}

const packError = (
  code: FirecrackerRuntimePackError["code"],
  message: string,
) => new FirecrackerRuntimePackError({ code, message })

export const decodeFirecrackerRuntimePackBinding = (
  boundaryValue: Schema.Schema.Type<typeof Schema.Unknown>,
) =>
  Schema.decodeUnknownEffect(
    FirecrackerRuntimePackBindingSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue)

export const requireFirecrackerRuntimePackSupply = (
  boundaryValue: Schema.Schema.Type<typeof Schema.Unknown>,
): Effect.Effect<FirecrackerRuntimePackBinding, FirecrackerRuntimePackError> =>
  Schema.decodeUnknownEffect(
    FirecrackerRuntimePackSupplyRequestSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue).pipe(
    Effect.mapError(() =>
      packError(
        "schema_refused",
        "Firecracker runtime-pack supply request was refused.",
      ),
    ),
    Effect.flatMap(({ binding, availability }) => {
      if (availability.packId !== binding.packId)
        return Effect.fail(
          packError(
            "pack_mismatch",
            "Runtime-pack availability names a different pack than the Firecracker binding.",
          ),
        )
      if (availability.state !== "available")
        return Effect.fail(
          packError(
            "pack_unavailable",
            `Firecracker runtime pack is ${availability.state}, not available.`,
          ),
        )
      if (availability.mode !== "managed")
        return Effect.fail(
          packError(
            "pack_mode_unsupported",
            "Firecracker guest artifacts are admitted only from managed runtime-pack supply.",
          ),
        )
      if (availability.version !== binding.version)
        return Effect.fail(
          packError(
            "pack_version_mismatch",
            "Runtime-pack availability version does not match the exact Firecracker binding.",
          ),
        )
      return Effect.succeed(binding)
    }),
  )

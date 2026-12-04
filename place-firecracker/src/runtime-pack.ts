import {
  PlaceRefSchema,
  PlaceSha256Schema,
} from "@outer/place-kernel/primitives"
import { Effect, Schema } from "effect"
import {
  FirecrackerArchitectureSchema,
  FirecrackerPinnedArtifactsSchema,
  type FirecrackerPinnedArtifact,
  type FirecrackerPinnedArtifacts,
} from "#firecracker/cell-contract"
import { strictBoundaryDecodeOptions } from "#firecracker/schema-boundary"

export const FIRECRACKER_RUNTIME_PACK_BINDING_SCHEMA_VERSION =
  "outer.firecracker-runtime-pack-binding.v1" as const

export const FIRECRACKER_RUNTIME_PACK_ID = "outer.firecracker.linux-guest"

const SemanticVersionSchema = Schema.String.check(
  Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u),
)

const FirecrackerRuntimePackSupplySchema = Schema.Struct({
  mode: Schema.Literal("managed"),
  authority: Schema.Literal("runtime_pack_recipe"),
})

export const FirecrackerRuntimePackBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    FIRECRACKER_RUNTIME_PACK_BINDING_SCHEMA_VERSION,
  ),
  packId: Schema.Literal(FIRECRACKER_RUNTIME_PACK_ID),
  version: SemanticVersionSchema,
  architecture: FirecrackerArchitectureSchema,
  contentAddress: PlaceSha256Schema,
  supply: FirecrackerRuntimePackSupplySchema,
  artifacts: FirecrackerPinnedArtifactsSchema,
}).check(
  Schema.makeFilter((binding) => {
    if (
      Object.values(binding.artifacts).some(
        (artifact) => artifact.architecture !== binding.architecture,
      )
    ) {
      return "Every pinned pack artifact must match the pack architecture."
    }
    return binding.artifacts.firecracker.version ===
      binding.artifacts.jailer.version
      ? undefined
      : "Firecracker and Jailer must be pinned at the same version."
  }),
)

export type FirecrackerRuntimePackBinding = Schema.Schema.Type<
  typeof FirecrackerRuntimePackBindingSchema
>

export const FirecrackerRuntimePackAvailabilitySchema = Schema.Struct({
  packId: PlaceRefSchema,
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

const FirecrackerPinnedArtifactRoleSchema = Schema.Literals([
  "firecracker",
  "jailer",
  "guestKernel",
  "rootfs",
])

type FirecrackerPinnedArtifactRole = Schema.Schema.Type<
  typeof FirecrackerPinnedArtifactRoleSchema
>

const pinnedArtifactRoles: ReadonlyArray<FirecrackerPinnedArtifactRole> = [
  "firecracker",
  "jailer",
  "guestKernel",
  "rootfs",
]

const FirecrackerPinnedArtifactsRequestSchema = Schema.Struct({
  binding: FirecrackerRuntimePackBindingSchema,
  artifacts: FirecrackerPinnedArtifactsSchema,
})

type FirecrackerRuntimePackBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

export class FirecrackerRuntimePackError extends Schema.TaggedError<FirecrackerRuntimePackError>()(
  "FirecrackerRuntimePackError",
  {
    code: Schema.Literals([
      "schema_refused",
      "pack_mismatch",
      "pack_unavailable",
      "pack_version_mismatch",
      "pack_mode_unsupported",
      "artifact_mismatch",
    ]),
    message: Schema.String,
    role: Schema.NullOr(FirecrackerPinnedArtifactRoleSchema),
  },
) {}

const packError = (
  code: FirecrackerRuntimePackError["code"],
  message: string,
  role: FirecrackerPinnedArtifactRole | null = null,
) => new FirecrackerRuntimePackError({ code, message, role })

const samePinnedArtifact = (
  left: FirecrackerPinnedArtifact,
  right: FirecrackerPinnedArtifact,
) =>
  left.artifactRef === right.artifactRef &&
  left.digest === right.digest &&
  left.version === right.version &&
  left.architecture === right.architecture

export const decodeFirecrackerRuntimePackBinding = (
  boundaryValue: FirecrackerRuntimePackBoundaryValue,
) =>
  Schema.decodeUnknownEffect(
    FirecrackerRuntimePackBindingSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue)

export const requireFirecrackerRuntimePackSupply = (
  boundaryValue: FirecrackerRuntimePackBoundaryValue,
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
      if (availability.packId !== binding.packId) {
        return Effect.fail(
          packError(
            "pack_mismatch",
            "Runtime-pack availability names a different pack than the Firecracker binding.",
          ),
        )
      }
      if (availability.state !== "available") {
        return Effect.fail(
          packError(
            "pack_unavailable",
            `Firecracker runtime pack is ${availability.state}, not available.`,
          ),
        )
      }
      if (availability.mode !== "managed") {
        return Effect.fail(
          packError(
            "pack_mode_unsupported",
            "Firecracker guest artifacts are admitted only from managed runtime-pack supply.",
          ),
        )
      }
      if (availability.version !== binding.version) {
        return Effect.fail(
          packError(
            "pack_version_mismatch",
            "Runtime-pack availability version does not match the exact Firecracker binding.",
          ),
        )
      }
      return Effect.succeed(binding)
    }),
  )

export const requireExactPinnedArtifacts = (
  boundaryValue: FirecrackerRuntimePackBoundaryValue,
): Effect.Effect<FirecrackerPinnedArtifacts, FirecrackerRuntimePackError> =>
  Schema.decodeUnknownEffect(
    FirecrackerPinnedArtifactsRequestSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue).pipe(
    Effect.mapError(() =>
      packError(
        "schema_refused",
        "Firecracker pinned-artifact request was refused.",
      ),
    ),
    Effect.flatMap(({ binding, artifacts }) => {
      const mismatch = pinnedArtifactRoles.find(
        (role) => !samePinnedArtifact(binding.artifacts[role], artifacts[role]),
      )
      return mismatch === undefined
        ? Effect.succeed(binding.artifacts)
        : Effect.fail(
            packError(
              "artifact_mismatch",
              `Admitted ${mismatch} artifact is not the exact validated runtime-pack artifact.`,
              mismatch,
            ),
          )
    }),
  )

import {
  PlacePositiveIntegerSchema,
  PlaceRefSchema,
  PlaceSha256Schema,
} from "@outer/place-kernel/primitives"
import { Schema } from "effect"
import { FirecrackerArchitectureSchema } from "#firecracker/cell-contract"

export const FIRECRACKER_COMPATIBILITY_IDENTITY_SCHEMA_VERSION =
  "outer.firecracker-compatibility-identity.v1" as const

export const FIRECRACKER_STATE_FLIP_DEADLINE_MAX_MS = 40_000

export const FirecrackerCompatibilityIdentitySchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    FIRECRACKER_COMPATIBILITY_IDENTITY_SCHEMA_VERSION,
  ),
  providerId: Schema.Literal("place-firecracker"),
  architecture: FirecrackerArchitectureSchema,
  firecracker: Schema.Struct({
    version: PlaceRefSchema,
    digest: PlaceSha256Schema,
  }),
  guestKernelDigest: PlaceSha256Schema,
  rootfsDigest: PlaceSha256Schema,
  execServer: Schema.Struct({
    protocolVersion: PlaceRefSchema,
  }),
  cpuTemplate: Schema.NullOr(PlaceRefSchema),
  cpuModelFingerprint: PlaceSha256Schema,
  smt: Schema.Boolean,
  storageFormat: Schema.Literal("ext4_private_generation"),
}).check(
  Schema.makeFilter((identity) =>
    identity.architecture === "aarch64" && identity.smt
      ? "Firecracker refuses SMT machine configuration on aarch64."
      : undefined,
  ),
)

export type FirecrackerCompatibilityIdentity = Schema.Schema.Type<
  typeof FirecrackerCompatibilityIdentitySchema
>

const TokenBucketSchema = Schema.Struct({
  size: PlacePositiveIntegerSchema,
  refillTimeMs: PlacePositiveIntegerSchema,
  oneTimeBurst: Schema.NullOr(PlacePositiveIntegerSchema),
})

export const FirecrackerRateLimiterPatchSchema = Schema.Struct({
  device: Schema.Literals(["drive", "network_interface"]),
  deviceId: PlaceRefSchema,
  bandwidth: Schema.NullOr(TokenBucketSchema),
  ops: Schema.NullOr(TokenBucketSchema),
})

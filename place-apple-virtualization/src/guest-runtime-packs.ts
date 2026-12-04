import type { ExecutionSurfaceRuntimePackGuestSupply } from "@outer/gate/contracts/execution-surface-placement"
import { RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY } from "@outer/gate/contracts/runtime-pack-supply-target"
import { Schema } from "effect"

const VIRTUALIZATION_GUEST_RUNTIME_PACKS_SCHEMA_VERSION =
  "outer-virtualization-guest-runtime-packs.v3" as const

export const APPLE_VIRTUALIZATION_HARNESS_ENVIRONMENT_MEMORY_BYTES = 2_147_483_648
export const APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL =
  "outer.exec-pack-cache.v1"

export const AppleVirtualizationGuestRuntimePacksSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    VIRTUALIZATION_GUEST_RUNTIME_PACKS_SCHEMA_VERSION,
  ),
  guestTarget: Schema.Struct({
    platform: Schema.Literal("linux"),
    architecture: Schema.Literal("arm64"),
    compatibilityTier: Schema.Literal("native"),
  }),
  delivery: Schema.Literal(RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY),
  placeMemoryBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(
      APPLE_VIRTUALIZATION_HARNESS_ENVIRONMENT_MEMORY_BYTES,
    ),
  ),
})

export type AppleVirtualizationGuestRuntimePacks = Schema.Schema.Type<
  typeof AppleVirtualizationGuestRuntimePacksSchema
>

export const APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET = {
  platform: "linux",
  architecture: "arm64",
  compatibilityTier: "native",
} as const

export const APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET = {
  platform: "darwin",
  architecture: "arm64",
  compatibilityTier: "native",
} as const

export const appleVirtualizationLinuxGuestRuntimePacks: AppleVirtualizationGuestRuntimePacks =
  {
    schemaVersion: VIRTUALIZATION_GUEST_RUNTIME_PACKS_SCHEMA_VERSION,
    guestTarget: { ...APPLE_VIRTUALIZATION_GUEST_RUNTIME_TARGET },
    delivery: RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY,
    placeMemoryBytes: APPLE_VIRTUALIZATION_HARNESS_ENVIRONMENT_MEMORY_BYTES,
  }

export const appleVirtualizationMacosGuestRuntimePackSupply: ExecutionSurfaceRuntimePackGuestSupply =
  {
    guestTarget: { ...APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET },
    delivery: RUNTIME_PACK_GUEST_VM_SETUP_DELIVERY,
  }

export function appleVirtualizationGuestRuntimePackSupply(input: {
  readonly declaration: AppleVirtualizationGuestRuntimePacks
}): ExecutionSurfaceRuntimePackGuestSupply {
  return {
    guestTarget: { ...input.declaration.guestTarget },
    delivery: input.declaration.delivery,
  }
}

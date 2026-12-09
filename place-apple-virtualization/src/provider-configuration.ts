import { SPACE_VM_DISK_DEFAULT_BYTES } from "@outer/gate/contracts/place-requirements"
import { Schema } from "effect"
import {
  APPLE_MACOS_PROVIDER_ID,
  APPLE_VIRTUALIZATION_PROVIDER_ID,
} from "#apple-virtualization/driver"
import { AppleVirtualizationHelperAttestationPolicySchema } from "@outermachines/visor/apple/helper-attestation"
import { AppleVirtualizationCapacityPolicySchema } from "@outermachines/visor/apple/host-probe"

export const VIRTUALIZATION_COMPUTER_CONFIGURATION_SCHEMA_VERSION =
  "outer-virtualization-computer-configuration.v1" as const

const AbsolutePathSchema = Schema.String.check(
  Schema.isPattern(/^\/.{1,4095}$/u),
)

export const AppleVirtualizationComputerConfigurationSchema = Schema.Struct({
  schemaVersion: Schema.Literal(
    VIRTUALIZATION_COMPUTER_CONFIGURATION_SCHEMA_VERSION,
  ),
  providerId: Schema.Literals([
    APPLE_VIRTUALIZATION_PROVIDER_ID,
    APPLE_MACOS_PROVIDER_ID,
  ]),
  gatewayInstanceRef: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
  ),
  privateStateRoot: AbsolutePathSchema,
  helperPath: AbsolutePathSchema,
  helperAttestationPolicy: AppleVirtualizationHelperAttestationPolicySchema,
  templateRoots: Schema.Struct({
    linux: Schema.NullOr(AbsolutePathSchema),
    macos: Schema.optional(Schema.NullOr(AbsolutePathSchema)),
  }),
  capacityPolicy: AppleVirtualizationCapacityPolicySchema,
})

export type AppleVirtualizationComputerConfiguration = Schema.Schema.Type<
  typeof AppleVirtualizationComputerConfigurationSchema
>

export const AppleVirtualizationProviderConfigurationSchema = Schema.Struct({
  ...AppleVirtualizationComputerConfigurationSchema.fields,
  computerId: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
})

export type AppleVirtualizationProviderConfiguration = Schema.Schema.Type<
  typeof AppleVirtualizationProviderConfigurationSchema
>

export const configuredTemplateRoot = (
  configuration: Pick<
    AppleVirtualizationProviderConfiguration,
    "templateRoots"
  >,
) =>
  configuration.templateRoots.linux ?? configuration.templateRoots.macos ?? null

export function appleVirtualizationPlaceDiskBytes(input: {
  readonly configuration: Pick<
    AppleVirtualizationProviderConfiguration,
    "capacityPolicy" | "templateRoots"
  >
  readonly requested?: number | undefined
}): number {
  const base = input.configuration.capacityPolicy.perPlace.writableDiskBytes
  if (input.configuration.templateRoots.linux === null) return base
  return Math.max(base, input.requested ?? SPACE_VM_DISK_DEFAULT_BYTES)
}

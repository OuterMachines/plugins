import { PlaceHostValidatorBindingSchema } from "@outer/services/place"
import { Schema } from "effect"

type Provider = Schema.Schema.Type<
  typeof PlaceHostValidatorBindingSchema.fields.provider
>

export const firecrackerCapabilityProviderMatchesLaunch = (
  reported: Provider,
  admitted: Provider,
) =>
  Schema.toEquivalence(PlaceHostValidatorBindingSchema.fields.provider)(
    reported,
    {
      providerId: admitted.providerId,
      providerFingerprint:
        admitted.declaredProviderFingerprint ?? admitted.providerFingerprint,
      locus: admitted.locus,
    },
  )

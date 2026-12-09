export function piModelServiceTierMappings(modelId: string) {
  switch (modelId) {
    case "gpt-5.6-sol":
    case "gpt-5.5":
    case "gpt-5.4":
      return { fast: "priority" } as const
    default:
      return undefined
  }
}

export function piModelNativeServiceTier(modelId: string, speedId: string) {
  return speedId === "fast"
    ? piModelServiceTierMappings(modelId)?.fast
    : undefined
}

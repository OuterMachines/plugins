import type { ModelListPrice } from "@outer/services/processor"

const listPriceProviders = [
  { prefix: "claude-", providerId: "anthropic" },
  { prefix: "gpt-", providerId: "openai" },
  { prefix: "gemini-", providerId: "google" },
  { prefix: "grok-", providerId: "xai" },
] as const

export function cursorListPrice(
  cursorModelId: string,
): ModelListPrice | undefined {
  const modelId = cursorModelId.trim()
  const provider = listPriceProviders.find((candidate) =>
    modelId.startsWith(candidate.prefix),
  )
  return provider === undefined
    ? undefined
    : { providerId: provider.providerId, modelId }
}

import type { ModelEgressUsageExtractor } from "@outer/services/model"

export const openAiResponsesUsage = {
  id: "openai_responses",
  version: "3",
  framing: "sse",
  fields: [
    {
      field: "inputTokens",
      paths: [
        ["usage", "input_tokens"],
        ["usage", "prompt_tokens"],
        ["response", "usage", "input_tokens"],
        ["message", "usage", "input_tokens"],
      ],
    },
    {
      field: "outputTokens",
      paths: [
        ["usage", "output_tokens"],
        ["usage", "completion_tokens"],
        ["response", "usage", "output_tokens"],
      ],
    },
    {
      field: "reasoningTokens",
      paths: [
        ["usage", "output_tokens_details", "reasoning_tokens"],
        ["usage", "reasoning_tokens"],
        ["response", "usage", "output_tokens_details", "reasoning_tokens"],
      ],
    },
    {
      field: "cacheReadTokens",
      paths: [
        ["usage", "input_tokens_details", "cached_tokens"],
        ["usage", "cache_read_input_tokens"],
        ["response", "usage", "input_tokens_details", "cached_tokens"],
        ["message", "usage", "cache_read_input_tokens"],
      ],
    },
    {
      field: "cacheWriteTokens",
      paths: [
        ["usage", "cache_creation_input_tokens"],
        ["usage", "input_tokens_details", "cache_write_tokens"],
        ["response", "usage", "input_tokens_details", "cache_write_tokens"],
        ["message", "usage", "cache_creation_input_tokens"],
      ],
    },
    {
      field: "totalTokens",
      paths: [
        ["usage", "total_tokens"],
        ["response", "usage", "total_tokens"],
      ],
    },
  ],
  terminal: {
    path: ["type"],
    values: [
      "response.completed",
      "response.incomplete",
      "response.failed",
      "response.done",
      "error",
    ],
    failed: ["response.failed", "error"],
  },
  model: {
    paths: [["response", "model"], ["model"]],
  },
} as const satisfies ModelEgressUsageExtractor

export const openAiChatUsage = {
  id: "openai_chat_completions",
  version: "3",
  framing: "sse",
  fields: [
    {
      field: "inputTokens",
      paths: [
        ["usage", "input_tokens"],
        ["usage", "prompt_tokens"],
        ["response", "usage", "input_tokens"],
        ["message", "usage", "input_tokens"],
      ],
    },
    {
      field: "outputTokens",
      paths: [
        ["usage", "output_tokens"],
        ["usage", "completion_tokens"],
        ["response", "usage", "output_tokens"],
      ],
    },
    {
      field: "reasoningTokens",
      paths: [
        ["usage", "output_tokens_details", "reasoning_tokens"],
        ["usage", "reasoning_tokens"],
        ["response", "usage", "output_tokens_details", "reasoning_tokens"],
      ],
    },
    {
      field: "cacheReadTokens",
      paths: [
        ["usage", "input_tokens_details", "cached_tokens"],
        ["usage", "prompt_tokens_details", "cached_tokens"],
        ["usage", "cache_read_input_tokens"],
        ["response", "usage", "input_tokens_details", "cached_tokens"],
        ["message", "usage", "cache_read_input_tokens"],
      ],
    },
    {
      field: "cacheWriteTokens",
      paths: [
        ["usage", "cache_creation_input_tokens"],
        ["usage", "prompt_tokens_details", "cache_write_tokens"],
        ["message", "usage", "cache_creation_input_tokens"],
      ],
    },
    {
      field: "totalTokens",
      paths: [
        ["usage", "total_tokens"],
        ["response", "usage", "total_tokens"],
      ],
    },
  ],
  terminal: {
    path: ["object"],
    values: ["chat.completion"],
    failed: [{ present: ["error"] }],
  },
  model: {
    paths: [["model"]],
  },
} as const satisfies ModelEgressUsageExtractor

export const anthropicMessagesUsage = {
  id: "anthropic_messages",
  version: "5",
  framing: "sse",
  fields: [
    {
      field: "uncachedInputTokens",
      paths: [
        ["usage", "input_tokens"],
        ["usage", "prompt_tokens"],
        ["response", "usage", "input_tokens"],
        ["message", "usage", "input_tokens"],
      ],
    },
    {
      field: "outputTokens",
      paths: [
        ["usage", "output_tokens"],
        ["usage", "completion_tokens"],
        ["response", "usage", "output_tokens"],
      ],
    },
    {
      field: "reasoningTokens",
      paths: [
        ["usage", "output_tokens_details", "reasoning_tokens"],
        ["usage", "reasoning_tokens"],
        ["response", "usage", "output_tokens_details", "reasoning_tokens"],
      ],
    },
    {
      field: "cacheReadTokens",
      paths: [
        ["usage", "input_tokens_details", "cached_tokens"],
        ["usage", "cache_read_input_tokens"],
        ["response", "usage", "input_tokens_details", "cached_tokens"],
        ["message", "usage", "cache_read_input_tokens"],
      ],
    },
    {
      field: "cacheWriteTokens",
      paths: [
        ["usage", "cache_creation_input_tokens"],
        ["message", "usage", "cache_creation_input_tokens"],
      ],
    },
    {
      field: "totalTokens",
      paths: [
        ["usage", "total_tokens"],
        ["response", "usage", "total_tokens"],
      ],
    },
  ],
  cacheLifetimes: [
    {
      seconds: 3600,
      paths: [
        ["usage", "cache_creation", "ephemeral_1h_input_tokens"],
        ["message", "usage", "cache_creation", "ephemeral_1h_input_tokens"],
      ],
    },
    {
      seconds: 300,
      paths: [
        ["usage", "cache_creation", "ephemeral_5m_input_tokens"],
        ["message", "usage", "cache_creation", "ephemeral_5m_input_tokens"],
      ],
    },
  ],
  terminal: {
    path: ["type"],
    values: ["error"],
    failed: ["error"],
  },
  model: {
    paths: [["message", "model"], ["model"]],
  },
} as const satisfies ModelEgressUsageExtractor

export const googleGenerativeUsage = {
  id: "google_generative_ai",
  version: "2",
  framing: "sse",
  fields: [
    {
      field: "inputTokens",
      paths: [
        ["usageMetadata", "promptTokenCount"],
        ["response", "usageMetadata", "promptTokenCount"],
      ],
    },
    {
      field: "outputTokens",
      paths: [
        ["usageMetadata", "candidatesTokenCount"],
        ["response", "usageMetadata", "candidatesTokenCount"],
      ],
    },
    {
      field: "reasoningTokens",
      paths: [
        ["usageMetadata", "thoughtsTokenCount"],
        ["response", "usageMetadata", "thoughtsTokenCount"],
      ],
    },
    {
      field: "cacheReadTokens",
      paths: [
        ["usageMetadata", "cachedContentTokenCount"],
        ["response", "usageMetadata", "cachedContentTokenCount"],
      ],
    },
    {
      field: "totalTokens",
      paths: [
        ["usageMetadata", "totalTokenCount"],
        ["response", "usageMetadata", "totalTokenCount"],
      ],
    },
  ],
  model: {
    paths: [["modelVersion"], ["response", "modelVersion"]],
  },
} as const satisfies ModelEgressUsageExtractor

export const anthropicRateLimit = [
  {
    source: "header",
    name: "anthropic-ratelimit-unified-reset",
    when: { name: "anthropic-ratelimit-unified-status", equals: "rejected" },
    units: "epoch_seconds",
  },
] as const
export const openAiRateLimit = [
  {
    source: "json",
    path: ["error", "resets_at"],
    when: { path: ["error", "type"], equals: "usage_limit_reached" },
    units: "epoch_seconds",
  },
  {
    source: "json",
    path: ["error", "resets_in_seconds"],
    when: { path: ["error", "type"], equals: "usage_limit_reached" },
    units: "delay_seconds",
  },
] as const

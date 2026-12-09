import type { CredentialProviderOAuthLoginCallbacks } from "@outer/services/provider-auth"
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  AuthInteraction,
  AuthPrompt,
  Context,
  Model,
  OAuthAuth,
  ProviderStreamOptions,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai"
import { normalizeContext } from "@earendil-works/pi-ai"
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth"
import { builtinModels } from "@earendil-works/pi-ai/providers/all"

// Prepared plugins are single-file Bun bundles, so lazy OAuth loaders cannot
// resolve pi-ai's sibling flow modules from the execution image at runtime.
registerBunOAuthFlows()

const piModels = builtinModels()

export function getPiProviders(): ReadonlyArray<string> {
  return piModels.getProviders().map((provider) => provider.id)
}

export function getPiProvider(providerId: string) {
  return piModels.getProvider(providerId)
}

export function getPiModels(providerId: string): ReadonlyArray<Model<Api>> {
  return piModels.getModels(providerId)
}

export function getPiModel(
  providerId: string,
  modelId: string,
): Model<Api> | undefined {
  return piModels.getModel(providerId, modelId)
}

function getPiModelProvider(model: Model<Api>) {
  const provider = piModels.getProvider(model.provider)
  if (!provider) {
    throw new Error(`pi-ai does not define provider "${model.provider}".`)
  }
  return provider
}

function isAnthropicMessagesModel(
  model: Model<Api>,
): model is Model<"anthropic-messages"> {
  return model.api === "anthropic-messages"
}

function withFullRequests(model: Model<Api>): Model<Api> {
  if (!isAnthropicMessagesModel(model)) return model
  return {
    ...model,
    compat: { ...model.compat, supportsMessageThreads: false },
  }
}

export function completePiModel(
  model: Model<Api>,
  context: Context,
  options: ProviderStreamOptions,
): Promise<AssistantMessage> {
  const sent = withFullRequests(model)
  return getPiModelProvider(sent)
    .stream(sent, normalizeContext(context), options)
    .result()
}

export function streamPiModel(
  model: Model<Api>,
  context: Context,
  options: ProviderStreamOptions,
): AssistantMessageEventStream {
  const sent = withFullRequests(model)
  return getPiModelProvider(sent).stream(
    sent,
    normalizeContext(context),
    options,
  )
}

export function streamPiModelSimple(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions,
): AssistantMessageEventStream {
  const sent = withFullRequests(model)
  return getPiModelProvider(sent).streamSimple(sent, context, options)
}

export function getPiOAuth(providerId: string): OAuthAuth | undefined {
  return piModels.getProvider(providerId)?.auth.oauth
}

function authPromptAbortError(): Error {
  return new Error("OAuth prompt cancelled.")
}

function runAuthPrompt<T>(
  operation: () => Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
): Promise<T> {
  const activeSignals = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  )
  if (activeSignals.some((signal) => signal.aborted)) {
    return Promise.reject(authPromptAbortError())
  }
  if (activeSignals.length === 0) return operation()

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(authPromptAbortError())
    }
    const cleanup = () => {
      for (const signal of activeSignals) {
        signal.removeEventListener("abort", onAbort)
      }
    }
    for (const signal of activeSignals) {
      signal.addEventListener("abort", onAbort, { once: true })
    }
    let result: Promise<T>
    try {
      result = operation()
    } catch (error) {
      cleanup()
      reject(error)
      return
    }
    result.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function promptPiOAuth(
  callbacks: CredentialProviderOAuthLoginCallbacks,
  prompt: AuthPrompt,
): Promise<string> {
  const operation = () => {
    switch (prompt.type) {
      case "select":
        return callbacks
          .onSelect({
            message: prompt.message,
            options: prompt.options.map(({ id, label }) => ({ id, label })),
          })
          .then((selection) => {
            if (selection === undefined) throw authPromptAbortError()
            return selection
          })
      case "manual_code":
        return callbacks.onManualCodeInput
          ? callbacks.onManualCodeInput()
          : callbacks.onPrompt({
              message: prompt.message,
              ...(prompt.placeholder
                ? { placeholder: prompt.placeholder }
                : {}),
            })
      case "secret":
      case "text":
        return callbacks.onPrompt({
          message: prompt.message,
          ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
        })
      default:
        throw new Error("Unsupported Pi OAuth prompt type.")
    }
  }
  return runAuthPrompt(operation, [callbacks.signal, prompt.signal])
}

export function piAuthInteraction(
  callbacks: CredentialProviderOAuthLoginCallbacks,
): AuthInteraction {
  return {
    ...(callbacks.signal ? { signal: callbacks.signal } : {}),
    prompt: (prompt) => promptPiOAuth(callbacks, prompt),
    notify: (event) => {
      switch (event.type) {
        case "auth_url":
          callbacks.onAuth({
            url: event.url,
            ...(event.instructions ? { instructions: event.instructions } : {}),
          })
          return
        case "device_code":
          const deviceCode = {
            userCode: event.userCode,
            verificationUri: event.verificationUri,
          }
          if (event.intervalSeconds !== undefined) {
            Object.assign(deviceCode, {
              intervalSeconds: event.intervalSeconds,
            })
          }
          if (event.expiresInSeconds !== undefined) {
            Object.assign(deviceCode, {
              expiresInSeconds: event.expiresInSeconds,
            })
          }
          callbacks.onDeviceCode(deviceCode)
          return
        case "progress":
          callbacks.onProgress?.(event.message)
          return
        case "info":
          callbacks.onProgress?.(event.message)
      }
    },
  }
}

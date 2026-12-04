import { randomBytes } from "node:crypto"

import { Effect, Context as EffectContext, Layer } from "effect"

function createPermissionToken(): string {
  return randomBytes(4).toString("hex").slice(0, 6).toUpperCase()
}

export interface IMessageServerStateStore {
  readonly getOrCreatePermissionToken: (requestId: string) => string
  readonly rememberPermissionRequestTarget: (
    requestId: string,
    chatGuid: string,
  ) => void
  readonly getPermissionRequestTarget: (requestId: string) => string | undefined
  readonly resolvePermissionRequestId: (token: string) => string | undefined
  readonly clearPermissionRequest: (requestId: string) => void
  readonly clearAll: () => void
}

interface IMessageServerStateApi {
  readonly store: IMessageServerStateStore
}

function createIMessageServerStateStore(): IMessageServerStateStore {
  const requestIdToToken = new Map<string, string>()
  const tokenToRequestId = new Map<string, string>()
  const requestIdToTargetChatGuid = new Map<string, string>()

  return {
    getOrCreatePermissionToken(requestId) {
      const existing = requestIdToToken.get(requestId)
      if (existing) {
        return existing
      }

      let token = createPermissionToken()
      while (tokenToRequestId.has(token)) {
        token = createPermissionToken()
      }

      requestIdToToken.set(requestId, token)
      tokenToRequestId.set(token, requestId)
      return token
    },
    rememberPermissionRequestTarget(requestId, chatGuid) {
      requestIdToTargetChatGuid.set(requestId, chatGuid)
    },
    getPermissionRequestTarget(requestId) {
      return requestIdToTargetChatGuid.get(requestId)
    },
    resolvePermissionRequestId(token) {
      return tokenToRequestId.get(token.trim().toUpperCase())
    },
    clearPermissionRequest(requestId) {
      const token = requestIdToToken.get(requestId)
      if (!token) {
        return
      }

      requestIdToToken.delete(requestId)
      tokenToRequestId.delete(token)
      requestIdToTargetChatGuid.delete(requestId)
    },
    clearAll() {
      requestIdToToken.clear()
      tokenToRequestId.clear()
      requestIdToTargetChatGuid.clear()
    },
  }
}

export class IMessageServerState extends EffectContext.Service<
  IMessageServerState,
  IMessageServerStateApi
>()("@outer/plugin-imessage/IMessageServerState") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() =>
      IMessageServerState.of({
        store: createIMessageServerStateStore(),
      }),
    ),
  )
}

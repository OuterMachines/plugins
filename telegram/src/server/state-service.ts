import { randomBytes } from "node:crypto"

import { Effect, Context as EffectContext, Layer } from "effect"

export interface TelegramPermissionMessageRef {
  readonly chatId: string
  readonly messageId: string
}

export interface TelegramServerStateStore {
  readonly rememberPermissionMessages: (
    requestId: string,
    refs: ReadonlyArray<TelegramPermissionMessageRef>,
  ) => void
  readonly rememberPermissionTargetChatId: (
    requestId: string,
    chatId: string,
  ) => void
  readonly getPermissionTargetChatId: (requestId: string) => string | undefined
  readonly takePermissionMessages: (
    requestId: string,
  ) => TelegramPermissionMessageRef[]
  readonly getOrCreatePermissionToken: (requestId: string) => string
  readonly resolvePermissionRequestId: (token: string) => string | null
  readonly clearPermissionRequest: (requestId: string) => void
  readonly getTypingHeartbeat: (
    chatJid: string,
  ) => ReturnType<typeof setInterval> | undefined
  readonly setTypingHeartbeat: (
    chatJid: string,
    interval: ReturnType<typeof setInterval>,
  ) => void
  readonly clearTypingHeartbeat: (chatJid: string) => void
  readonly clearAllTypingHeartbeats: () => void
}

interface TelegramServerStateApi extends TelegramServerStateStore {
  readonly store: TelegramServerStateStore
}

function createTelegramServerStateStore(): TelegramServerStateStore {
  const permissionMessageRefs = new Map<
    string,
    TelegramPermissionMessageRef[]
  >()
  const permissionTargetChatIds = new Map<string, string>()
  const permissionTokensByRequestId = new Map<string, string>()
  const requestIdsByPermissionToken = new Map<string, string>()
  const typingHeartbeats = new Map<string, ReturnType<typeof setInterval>>()

  return {
    rememberPermissionMessages(requestId, refs) {
      permissionMessageRefs.set(requestId, [...refs])
    },
    rememberPermissionTargetChatId(requestId, chatId) {
      permissionTargetChatIds.set(requestId, chatId)
    },
    getPermissionTargetChatId(requestId) {
      return permissionTargetChatIds.get(requestId)
    },
    takePermissionMessages(requestId) {
      const refs = permissionMessageRefs.get(requestId) || []
      permissionMessageRefs.delete(requestId)
      permissionTargetChatIds.delete(requestId)
      return refs
    },
    getOrCreatePermissionToken(requestId) {
      const existing = permissionTokensByRequestId.get(requestId)
      if (existing) {
        return existing
      }

      let token = ""
      do {
        token = randomBytes(6).toString("base64url")
      } while (requestIdsByPermissionToken.has(token))

      permissionTokensByRequestId.set(requestId, token)
      requestIdsByPermissionToken.set(token, requestId)
      return token
    },
    resolvePermissionRequestId(token) {
      return requestIdsByPermissionToken.get(token) || null
    },
    clearPermissionRequest(requestId) {
      const token = permissionTokensByRequestId.get(requestId)
      if (token) {
        requestIdsByPermissionToken.delete(token)
        permissionTokensByRequestId.delete(requestId)
      }
      permissionMessageRefs.delete(requestId)
      permissionTargetChatIds.delete(requestId)
    },
    getTypingHeartbeat(chatJid) {
      return typingHeartbeats.get(chatJid)
    },
    setTypingHeartbeat(chatJid, interval) {
      typingHeartbeats.set(chatJid, interval)
    },
    clearTypingHeartbeat(chatJid) {
      const interval = typingHeartbeats.get(chatJid)
      if (interval) {
        clearInterval(interval)
        typingHeartbeats.delete(chatJid)
      }
    },
    clearAllTypingHeartbeats() {
      for (const chatJid of typingHeartbeats.keys()) {
        this.clearTypingHeartbeat(chatJid)
      }
    },
  }
}

export class TelegramServerState extends EffectContext.Service<
  TelegramServerState,
  TelegramServerStateApi
>()("@outer/plugin-telegram/TelegramServerState") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => {
      const store = createTelegramServerStateStore()
      return TelegramServerState.of({
        store,
        ...store,
      })
    }),
  )
}

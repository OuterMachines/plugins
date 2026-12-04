import type { PluginUserServiceRuntimeContext } from "@outer/authoring"

type InteractionDeliveryRefs = {
  runId?: string
  threadId?: string
}

export async function createInteractionRelay(input: {
  runtime: PluginUserServiceRuntimeContext
  transportId: string
  serverId: string
  requestMethod: string
  resolvedMethod: string
}): Promise<{
  dispose: () => Promise<void> | void
}> {
  return await input.runtime.messaging.subscribeConversationEvents({
    transportId: input.transportId,
    listener: async (event) => {
      if (event.type === "interaction_request") {
        const request = event.request
        const deliveryRefs: InteractionDeliveryRefs = {}
        if (request.delivery.runId) deliveryRefs.runId = request.delivery.runId
        if (request.delivery.threadId) {
          deliveryRefs.threadId = request.delivery.threadId
        }
        if (request.kind === "permission") {
          await input.runtime.mcp.sendNotification({
            serverId: input.serverId,
            method: input.requestMethod,
            params: {
              kind: "permission",
              requestId: request.requestId,
              chatJid: request.delivery.chatJid,
              presentation: request.presentation,
              payload: request.payload,
              ...deliveryRefs,
            },
          })
          return
        }

        await input.runtime.mcp.sendNotification({
          serverId: input.serverId,
          method: input.requestMethod,
          params: {
            kind: "elicitation",
            requestId: request.requestId,
            chatJid: request.delivery.chatJid,
            presentation: request.presentation,
            payload: request.payload,
            ...deliveryRefs,
            createdAt: request.createdAt,
          },
        })
        return
      }

      if (event.type !== "interaction_resolved") {
        return
      }

      await input.runtime.mcp.sendNotification({
        serverId: input.serverId,
        method: input.resolvedMethod,
        params: {
          requestId: event.requestId,
          kind: event.kind,
          reply: event.reply,
        },
      })
    },
  })
}

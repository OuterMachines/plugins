import { startManagedProcessParentMonitor } from "@outer/plugin-helpers/managed-process"
import { Layer, ManagedRuntime } from "effect"

import { SlackServerApp } from "#slack/server/app-service"
import { SlackAppSocketService } from "#slack/server/app-socket-service"
import { SlackClientService } from "#slack/server/client-service"
import { SlackServerConfig } from "#slack/server/config"
import { SlackServerState } from "#slack/server/state-service"

process.title = process.env.OUTER_MANAGED_APP_PROCESS_TITLE || "Outer Slack"

const slackServerLayer = SlackServerApp.layer.pipe(
  Layer.provide(SlackServerState.layer),
  Layer.provide(SlackAppSocketService.layer),
  Layer.provide(SlackClientService.layer),
  Layer.provide(SlackServerConfig.layer),
)

const runtime = ManagedRuntime.make(slackServerLayer)

let shuttingDown = false
let parentMonitor: ReturnType<typeof startManagedProcessParentMonitor> = null

const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  try {
    await runtime.dispose()
  } finally {
    parentMonitor?.dispose()
    process.exit(0)
  }
}

parentMonitor = startManagedProcessParentMonitor({ onParentExit: shutdown })

process.on("SIGINT", () => {
  void shutdown()
})

process.on("SIGTERM", () => {
  void shutdown()
})

try {
  await runtime.runPromise(SlackServerApp.use((app) => app.start()))
} catch (error) {
  await runtime.dispose().catch(() => {})
  throw error
}

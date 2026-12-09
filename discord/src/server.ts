import { startManagedProcessParentMonitor } from "@outer/plugin-helpers/managed-process"
import { Layer, ManagedRuntime } from "effect"

import { DiscordServerApp } from "./server/app-service.js"
import { DiscordAppSocketService } from "./server/app-socket-service.js"
import { DiscordClientService } from "./server/client-service.js"
import { DiscordServerConfig } from "./server/config.js"
import { DiscordServerState } from "./server/state-service.js"

process.title = process.env.OUTER_MANAGED_APP_PROCESS_TITLE || "Outer Discord"

const discordServerLayer = DiscordServerApp.layer.pipe(
  Layer.provide(DiscordServerState.layer),
  Layer.provide(DiscordAppSocketService.layer),
  Layer.provide(DiscordClientService.layer),
  Layer.provide(DiscordServerConfig.layer),
)

const runtime = ManagedRuntime.make(discordServerLayer)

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
  await runtime.runPromise(DiscordServerApp.use((app) => app.start()))
} catch (error) {
  await runtime.dispose().catch(() => {})
  throw error
}

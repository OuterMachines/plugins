import { startManagedProcessParentMonitor } from "@outer/plugin-helpers/managed-process"
import { Layer, ManagedRuntime } from "effect"

import { TelegramServerApp } from "#telegram/server/app-service"
import { TelegramAppSocketService } from "#telegram/server/app-socket-service"
import { TelegramClientService } from "#telegram/server/client-service"
import {
  isMissingTelegramServerConfigError,
  TelegramServerConfig,
} from "#telegram/server/config"
import { TelegramServerState } from "#telegram/server/state-service"

process.title = process.env.OUTER_MANAGED_APP_PROCESS_TITLE || "Outer Telegram"

const telegramServerLayer = TelegramServerApp.layer.pipe(
  Layer.provide(TelegramServerState.layer),
  Layer.provide(TelegramAppSocketService.layer),
  Layer.provide(TelegramClientService.layer),
  Layer.provide(TelegramServerConfig.layer),
)

const runtime = ManagedRuntime.make(telegramServerLayer)

let shuttingDown = false
let keepAliveTimer: ReturnType<typeof setInterval> | undefined
let parentMonitor: ReturnType<typeof startManagedProcessParentMonitor> = null

const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  try {
    await runtime.dispose()
  } finally {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer)
      keepAliveTimer = undefined
    }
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
  await runtime.runPromise(TelegramServerApp.use((app) => app.start()))
  keepAliveTimer = setInterval(() => undefined, 60_000)
} catch (error) {
  await runtime.dispose().catch(() => undefined)
  if (isMissingTelegramServerConfigError(error)) {
    console.warn(error.message)
  } else {
    console.error(
      `Telegram managed app failed to start: ${
        error instanceof Error ? error.stack || error.message : String(error)
      }`,
    )
    throw error
  }
}

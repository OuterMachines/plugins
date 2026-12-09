import { startManagedProcessParentMonitor } from "@outer/plugin-helpers/managed-process"
import { Layer, ManagedRuntime } from "effect"

import { IMessageServerApp } from "./server/app-service.js"
import { IMessageAppSocketService } from "./server/app-socket-service.js"
import {
  IMessageServerConfig,
  isMissingIMessageServerConfigError,
} from "./server/config.js"
import { IMessageServerState } from "./server/state-service.js"

process.title = process.env.OUTER_MANAGED_APP_PROCESS_TITLE || "Outer iMessage"

const iMessageServerLayer = IMessageServerApp.layer.pipe(
  Layer.provide(IMessageServerState.layer),
  Layer.provide(IMessageAppSocketService.layer),
  Layer.provide(IMessageServerConfig.layer),
)

const runtime = ManagedRuntime.make(iMessageServerLayer)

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
  await runtime.runPromise(IMessageServerApp.use((app) => app.start()))
  keepAliveTimer = setInterval(() => undefined, 60_000)
} catch (error) {
  await runtime.dispose().catch(() => undefined)
  if (isMissingIMessageServerConfigError(error)) {
    console.warn(error.message)
  } else {
    console.error(
      `iMessage managed app failed to start: ${
        error instanceof Error ? error.stack || error.message : String(error)
      }`,
    )
    throw error
  }
}

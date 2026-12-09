import { startManagedProcessParentMonitor } from "@outer/plugin-helpers/managed-process"
import { Layer, ManagedRuntime } from "effect"
import { LinqServerApp } from "#linq/server/app-service"
import { LinqAppSocketService } from "#linq/server/app-socket-service"
import { LinqServerConfig } from "#linq/server/config"
import { LinqServerState } from "#linq/server/state"
import * as BunServices from "@outer/utils/bun-services"

process.title = process.env.OUTER_MANAGED_APP_PROCESS_TITLE || "Outer Linq"

const linqServerLayer = LinqServerApp.layer.pipe(
  Layer.provide(LinqServerState.layer),
  Layer.provide(LinqAppSocketService.layer),
  Layer.provide(LinqServerConfig.layer),
  Layer.provide(BunServices.layer),
)

const runtime = ManagedRuntime.make(linqServerLayer)

let shuttingDown = false
let parentMonitor: ReturnType<typeof startManagedProcessParentMonitor> = null

const shutdown = async (): Promise<void> => {
  if (shuttingDown) return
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
  await runtime.runPromise(LinqServerApp.use((app) => app.start()))
} catch (error) {
  await runtime.dispose().catch(() => {})
  throw error
}

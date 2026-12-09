import { Predicate } from "effect"

export const OUTER_MANAGED_PROCESS_PARENT_PID_ENV =
  "OUTER_MANAGED_PROCESS_PARENT_PID"

const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_FORCE_EXIT_AFTER_MS = 1_000

export type ManagedProcessParentMonitor = {
  readonly dispose: () => void
}

export type ManagedProcessParentMonitorOptions = {
  readonly parentPidEnv?: string
  readonly pollIntervalMs?: number
  readonly forceExitAfterMs?: number
  readonly onParentExit?: () => Promise<void> | void
  readonly exit?: (code: number) => void
}

function parseParentPid(value: string | undefined): number | null {
  const pid = Number.parseInt(value?.trim() ?? "", 10)
  if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) {
    return null
  }
  return pid
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code =
      Predicate.isObject(error) &&
      "code" in error &&
      Predicate.isString(error.code)
        ? error.code
        : undefined
    return code === "EPERM"
  }
}

export function startManagedProcessParentMonitor(
  options: ManagedProcessParentMonitorOptions = {},
): ManagedProcessParentMonitor | null {
  const envName = options.parentPidEnv ?? OUTER_MANAGED_PROCESS_PARENT_PID_ENV
  const parentPid = parseParentPid(process.env[envName])
  if (!parentPid) return null

  const pollIntervalMs = Math.max(
    1,
    Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
  )
  const forceExitAfterMs = Math.max(
    1,
    Math.floor(options.forceExitAfterMs ?? DEFAULT_FORCE_EXIT_AFTER_MS),
  )
  const exit = options.exit ?? ((code: number) => process.exit(code))
  let disposed = false
  let exiting = false
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined

  const timer = setInterval(() => {
    if (disposed || exiting || processExists(parentPid)) return
    exiting = true
    clearInterval(timer)
    forceExitTimer = setTimeout(() => {
      exit(0)
    }, forceExitAfterMs)
    forceExitTimer.unref?.()
    void Promise.resolve(options.onParentExit?.()).finally(() => {
      if (forceExitTimer) {
        clearTimeout(forceExitTimer)
        forceExitTimer = undefined
      }
      exit(0)
    })
  }, pollIntervalMs)
  timer.unref?.()

  return {
    dispose: () => {
      disposed = true
      clearInterval(timer)
      if (forceExitTimer) {
        clearTimeout(forceExitTimer)
        forceExitTimer = undefined
      }
    },
  }
}

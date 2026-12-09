import type { ExtensionRuntime } from "@earendil-works/pi-coding-agent"

export function refreshToolsOncePerBurst(runtime: ExtensionRuntime) {
  const refresh = runtime.refreshTools
  const getActiveTools = runtime.getActiveTools
  const getAllTools = runtime.getAllTools
  const setActiveTools = runtime.setActiveTools
  let owed = false
  const settle = () => {
    if (!owed) return
    owed = false
    refresh()
  }
  runtime.refreshTools = () => {
    if (owed) return
    owed = true
    queueMicrotask(settle)
  }
  runtime.getActiveTools = () => {
    settle()
    return getActiveTools()
  }
  runtime.getAllTools = () => {
    settle()
    return getAllTools()
  }
  runtime.setActiveTools = (toolNames) => {
    settle()
    setActiveTools(toolNames)
  }
}

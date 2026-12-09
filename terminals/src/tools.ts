import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { terminalTools as describedTools } from "@outermachines/terminals/tools"
import { OUTER_TOOL_TEXTS } from "#outer-terminals/wording"

export const TERMINALS_PLUGIN_ID = "terminals"
export const TERMINALS_SERVER_ID = "terminals"

export const terminalTools: ReadonlyArray<ManagedMcpServerTool> =
  describedTools(OUTER_TOOL_TEXTS)

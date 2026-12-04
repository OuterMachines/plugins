import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"

export const TERMINALS_PLUGIN_ID = "terminals"
export const TERMINALS_SERVER_ID = "terminals"

export const OPEN_TOOL = "terminal_open"
export const READ_TOOL = "terminal_read"
export const SEND_TOOL = "terminal_send"
export const WAIT_TOOL = "terminal_wait"
export const CLOSE_TOOL = "terminal_close"
export const LIST_TOOL = "terminal_list"

export const DESCRIBED_TOOLS = [
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  WAIT_TOOL,
  CLOSE_TOOL,
  LIST_TOOL,
] as const

const terminal = {
  type: "string",
  description:
    "The terminal's id from terminal_open or terminal_list; the id alone reaches it in whichever place it is.",
}

export const terminalTools: ReadonlyArray<ManagedMcpServerTool> = [
  {
    name: OPEN_TOOL,
    description:
      "Open a terminal in a place: a shell, or a shell running command. It stays open between turns; later calls name only its id.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "A command line to run." },
        folder: { type: "string", description: "Its starting folder." },
        label: { type: "string", description: "A short name." },
      },
      additionalProperties: false,
    },
  },
  {
    name: READ_TOOL,
    description:
      "Read a terminal's screen as text, or with lines its last lines of scrollback.",
    inputSchema: {
      type: "object",
      properties: {
        terminal,
        lines: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Scrollback lines to include above the screen.",
        },
      },
      required: ["terminal"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: SEND_TOOL,
    description:
      'Type into a terminal. At its prompt send one whole command line as text with keys ["Enter"] (each line runs as its own bash -c; folder and variables carry; jobs, fg, bg, wait and kill %n work); a running program takes any text and keys such as "Enter", "C-c", "C-z", "Up", "Tab", "Escape".',
    inputSchema: {
      type: "object",
      properties: {
        terminal,
        text: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
      },
      required: ["terminal"],
      additionalProperties: false,
    },
  },
  {
    name: WAIT_TOOL,
    description:
      'Wait until a terminal shows text, its program exits, it is back at its prompt, or it goes quiet. Answers "stalled" when output stopped first, "timed_out" when time ran out.',
    inputSchema: {
      type: "object",
      properties: {
        terminal,
        for: { type: "string", enum: ["text", "prompt", "exit", "quiet"] },
        text: { type: "string" },
        seconds: {
          type: "number",
          minimum: 1,
          maximum: 300,
          description: "At most this long, 30 when absent.",
        },
      },
      required: ["terminal", "for"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: CLOSE_TOOL,
    description: "Close a terminal and end what runs in it.",
    inputSchema: {
      type: "object",
      properties: { terminal },
      required: ["terminal"],
      additionalProperties: false,
    },
  },
  {
    name: LIST_TOOL,
    description:
      "List this Task's terminals in every place, or in the place named.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
]

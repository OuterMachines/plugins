import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { Schema, type Types } from "effect"

const TabIdSchema = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "The tab to use, from browser_open. Defaults to this Task's newest tab.",
  }),
)

const RefSchema = Schema.String.check(Schema.isMinLength(1)).annotate({
  description: "An element ref from the latest browser_snapshot, such as e12.",
})

const UrlSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    /^(https?:|about:blank$|data:)/i.test(value.trim())
      ? undefined
      : "Use an http, https, data or about:blank URL.",
  ),
)

const TimeoutSchema = Schema.optionalKey(
  Schema.Number.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(120_000),
  ).annotate({ description: "Milliseconds to wait, at most 120000." }),
)

const OpenSchema = Schema.Struct({
  url: Schema.optionalKey(UrlSchema),
})

const NavigateSchema = Schema.Struct({
  tabId: TabIdSchema,
  url: Schema.optionalKey(UrlSchema),
  action: Schema.optionalKey(Schema.Literals(["back", "forward", "reload"])),
}).check(
  Schema.makeFilter((input) =>
    (input.url === undefined) !== (input.action === undefined)
      ? undefined
      : "Give either a url or an action.",
  ),
)

const SnapshotSchema = Schema.Struct({
  tabId: TabIdSchema,
  includeImage: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Attach a PNG screenshot of the viewport. Use only when the text snapshot is not enough.",
    }),
  ),
})

const ClickSchema = Schema.Struct({
  tabId: TabIdSchema,
  ref: RefSchema,
  button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
  doubleClick: Schema.optionalKey(Schema.Boolean),
})

const TypeSchema = Schema.Struct({
  tabId: TabIdSchema,
  ref: Schema.optionalKey(RefSchema),
  text: Schema.String,
  clear: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Replace the field's text instead of adding to it.",
    }),
  ),
  submit: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Press Enter after typing." }),
  ),
})

const PressSchema = Schema.Struct({
  tabId: TabIdSchema,
  key: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "A key or chord in Playwright form, such as Enter, Escape, ArrowDown or ControlOrMeta+A.",
  }),
})

const HoverSchema = Schema.Struct({
  tabId: TabIdSchema,
  ref: RefSchema,
})

const ScrollSchema = Schema.Struct({
  tabId: TabIdSchema,
  ref: Schema.optionalKey(RefSchema),
  deltaX: Schema.optionalKey(Schema.Number),
  deltaY: Schema.optionalKey(Schema.Number),
})

const EvaluateSchema = Schema.Struct({
  tabId: TabIdSchema,
  expression: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "A JavaScript expression evaluated in the page. Promises are awaited; the value is returned as JSON.",
  }),
  timeoutMs: TimeoutSchema,
})

const WaitForSchema = Schema.Struct({
  tabId: TabIdSchema,
  text: Schema.optionalKey(Schema.String),
  textGone: Schema.optionalKey(Schema.String),
  urlIncludes: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(RefSchema),
  timeoutMs: TimeoutSchema,
})

const CloseSchema = Schema.Struct({
  tabId: TabIdSchema,
})

const TabOnlySchema = Schema.Struct({
  tabId: TabIdSchema,
})

const DialogSchema = Schema.Struct({
  tabId: TabIdSchema,
  action: Schema.Literals(["accept", "dismiss"]),
  promptText: Schema.optionalKey(
    Schema.String.annotate({
      description: "Text to answer a prompt dialog with, when accepting it.",
    }),
  ),
})

const SelectSchema = Schema.Struct({
  tabId: TabIdSchema,
  ref: RefSchema,
  values: Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
    description:
      "Options to choose in a native <select>, each by its value or its label. More than one only for a multiple select.",
  }),
})

const DragSchema = Schema.Struct({
  tabId: TabIdSchema,
  source: RefSchema,
  target: RefSchema,
})

const AbsolutePathSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.startsWith("/") ? undefined : "Give an absolute path.",
  ),
)

const UploadSchema = Schema.Struct({
  tabId: TabIdSchema,
  paths: Schema.Array(AbsolutePathSchema).annotate({
    description:
      "Absolute paths of the files, as this Task's commands see them in the place, such as a file under its temporary/ or .outer/files/ folder or a file a tool returned. An empty list cancels an open file picker.",
  }),
  ref: Schema.optionalKey(
    RefSchema.annotate({
      description:
        "An <input type=file> to set directly. Leave it out to answer the file picker the page opened.",
    }),
  ),
})

const VIEWPORT_PRESET_IDS = [
  "iphone-se",
  "iphone-xr",
  "iphone-12-pro",
  "iphone-14-pro-max",
  "pixel-7",
  "samsung-galaxy-s8-plus",
  "samsung-galaxy-s20-ultra",
  "ipad-mini",
  "ipad-air",
  "ipad-pro",
  "surface-pro-7",
  "surface-duo",
  "galaxy-z-fold-5",
  "asus-zenbook-fold",
  "samsung-galaxy-a51-71",
  "nest-hub",
  "nest-hub-max",
] as const

export const VIEWPORT_PRESETS = {
  "iphone-se": { width: 375, height: 667 },
  "iphone-xr": { width: 414, height: 896 },
  "iphone-12-pro": { width: 390, height: 844 },
  "iphone-14-pro-max": { width: 430, height: 932 },
  "pixel-7": { width: 412, height: 915 },
  "samsung-galaxy-s8-plus": { width: 360, height: 740 },
  "samsung-galaxy-s20-ultra": { width: 412, height: 915 },
  "ipad-mini": { width: 768, height: 1024 },
  "ipad-air": { width: 820, height: 1180 },
  "ipad-pro": { width: 1024, height: 1366 },
  "surface-pro-7": { width: 912, height: 1368 },
  "surface-duo": { width: 540, height: 720 },
  "galaxy-z-fold-5": { width: 344, height: 882 },
  "asus-zenbook-fold": { width: 853, height: 1280 },
  "samsung-galaxy-a51-71": { width: 412, height: 914 },
  "nest-hub": { width: 1024, height: 600 },
  "nest-hub-max": { width: 1280, height: 800 },
} as const satisfies Record<
  (typeof VIEWPORT_PRESET_IDS)[number],
  { readonly width: number; readonly height: number }
>

const SideSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(200),
  Schema.isLessThanOrEqualTo(3840),
)

const ResizeSchema = Schema.Struct({
  tabId: TabIdSchema,
  mode: Schema.Literals(["fill", "freeform", "preset"]),
  width: Schema.optionalKey(SideSchema),
  height: Schema.optionalKey(SideSchema),
  preset: Schema.optionalKey(Schema.Literals(VIEWPORT_PRESET_IDS)),
  orientation: Schema.optionalKey(Schema.Literals(["portrait", "landscape"])),
}).check(
  Schema.makeFilter((input) =>
    input.mode === "freeform" &&
    (input.width === undefined || input.height === undefined)
      ? "Give width and height with mode freeform."
      : input.mode === "preset" && input.preset === undefined
        ? "Give a preset with mode preset."
        : undefined,
  ),
)

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const ACTING = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const

const inputSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

export type BrowserToolSpec<A, I> = {
  readonly descriptor: ManagedMcpServerTool
  readonly schema: Schema.Codec<A, I>
}

const spec = <A, I>(definition: {
  readonly name: string
  readonly description: string
  readonly schema: Schema.Codec<A, I>
  readonly annotations: typeof READ_ONLY | typeof ACTING
}): BrowserToolSpec<A, I> => {
  const descriptor: Types.Mutable<ManagedMcpServerTool> = {
    name: definition.name,
    description: definition.description,
    inputSchema: inputSchema(definition.schema),
    annotations: definition.annotations,
    web: true,
  }
  return { descriptor, schema: definition.schema }
}

export const browserToolSpecs = {
  open: spec({
    name: "browser_open",
    description:
      "Open a new tab in this Task's own headless browser and return its tabId. For agent-driven headless automation only — never opens a UI browser pane for the person (use tools.tasks.sendMessage links, or update_task open_port + links for local servers, to give the person a card that opens in Outer's browser pane). The Task's tabs share cookies and storage; other Tasks never see them. Pages opened by the page become new tabs.",
    schema: OpenSchema,
    annotations: ACTING,
  }),
  navigate: spec({
    name: "browser_navigate",
    description:
      "Go to a URL in a tab, or go back, forward or reload. Then read the page with browser_snapshot.",
    schema: NavigateSchema,
    annotations: ACTING,
  }),
  snapshot: spec({
    name: "browser_snapshot",
    description:
      "Read a tab: URL, title, open tabs, an accessibility tree whose [ref=...] values the other browser tools take, the visible text, and recent console errors and failed requests, bounded to 20,000 characters with a note of what was left out. Set includeImage for a screenshot.",
    schema: SnapshotSchema,
    annotations: READ_ONLY,
  }),
  click: spec({
    name: "browser_click",
    description: "Click an element by its ref from the latest snapshot.",
    schema: ClickSchema,
    annotations: ACTING,
  }),
  type: spec({
    name: "browser_type",
    description:
      "Type text into a field by ref, or into the focused field when ref is omitted.",
    schema: TypeSchema,
    annotations: ACTING,
  }),
  press: spec({
    name: "browser_press",
    description: "Press a key or chord in a tab.",
    schema: PressSchema,
    annotations: ACTING,
  }),
  hover: spec({
    name: "browser_hover",
    description: "Move the mouse over an element by ref.",
    schema: HoverSchema,
    annotations: READ_ONLY,
  }),
  scroll: spec({
    name: "browser_scroll",
    description:
      "Scroll the page, or an element by ref, by deltaX and deltaY pixels.",
    schema: ScrollSchema,
    annotations: READ_ONLY,
  }),
  evaluate: spec({
    name: "browser_evaluate",
    description:
      "Evaluate a JavaScript expression in a tab and return its JSON value. Page script can change anything on the page.",
    schema: EvaluateSchema,
    annotations: ACTING,
  }),
  waitFor: spec({
    name: "browser_wait_for",
    description:
      "Wait until text appears, text disappears, the URL includes a string, or a ref exists. With no condition, waits timeoutMs up to 10 seconds.",
    schema: WaitForSchema,
    annotations: READ_ONLY,
  }),
  status: spec({
    name: "browser_status",
    description:
      "List this Task's tabs, or one tab by tabId, with each one's URL, title, whether it is still loading, its viewport size, an open dialog or file picker, and a recording in progress.",
    schema: Schema.Struct({
      tabId: Schema.optionalKey(
        Schema.String.annotate({ description: "Read only this tab." }),
      ),
    }),
    annotations: READ_ONLY,
  }),
  dialog: spec({
    name: "browser_dialog",
    description:
      "Accept or dismiss the alert, confirm, prompt or leave-page dialog open in a tab. Give promptText to accept a prompt with text. While a dialog is open the page answers nothing else.",
    schema: DialogSchema,
    annotations: ACTING,
  }),
  select: spec({
    name: "browser_select",
    description:
      "Choose options in a native <select> by ref. For a custom dropdown, click it open and click the option instead.",
    schema: SelectSchema,
    annotations: ACTING,
  }),
  drag: spec({
    name: "browser_drag",
    description: "Drag the source element onto the target element, by refs.",
    schema: DragSchema,
    annotations: ACTING,
  }),
  upload: spec({
    name: "browser_upload",
    description:
      "Give files to a page: answer the file picker the page opened (browser_status shows one), or set an <input type=file> by ref.",
    schema: UploadSchema,
    annotations: ACTING,
  }),
  resize: spec({
    name: "browser_resize",
    description:
      "Change a tab's viewport: mode fill for the default 1280x800, freeform with width and height, or preset with a device name and orientation. Changes the page's CSS size only, not its user agent.",
    schema: ResizeSchema,
    annotations: READ_ONLY,
  }),
  recordingStart: spec({
    name: "browser_recording_start",
    description:
      "Start recording a tab as a video. Stop it with browser_recording_stop.",
    schema: TabOnlySchema,
    annotations: READ_ONLY,
  }),
  recordingStop: spec({
    name: "browser_recording_stop",
    description:
      "Stop recording a tab. The result gives the video, at most 50 MiB, as a file you can attach to a message for the person.",
    schema: TabOnlySchema,
    annotations: READ_ONLY,
  }),
  close: spec({
    name: "browser_close",
    description:
      "Close a tab of this Task. Closing its last tab discards the Task's cookies and storage.",
    schema: CloseSchema,
    annotations: READ_ONLY,
  }),
}

export const browserToolDescriptors = Object.values(browserToolSpecs).map(
  (tool) => tool.descriptor,
)

import {
  type BrowserCall,
  type BrowserTab,
  TASK_TAB_LIMIT,
  type TaskBrowsers,
  VIEWPORT,
} from "#browser/browser"
import {
  BrowserToolError,
  DIAGNOSTIC_TAIL,
  answerDialog,
  answerFileChooser,
  attempt,
  captureScreenshot,
  click,
  dialogOpens,
  drag,
  evaluate,
  hover,
  press,
  readPageState,
  readSnapshot,
  readTypingPage,
  boundSnapshot,
  resizeViewport,
  scroll,
  selectOption,
  setInputFiles,
  type,
  waitFor,
} from "#browser/page"
import { startRecording, stopRecording } from "#browser/recording"
import {
  type BrowserToolSpec,
  VIEWPORT_PRESETS,
  browserToolSpecs,
} from "#browser/tool-specs"
import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import type { TypingPage } from "@outer/gate/contracts/passwords"
import {
  PLACE_HANDLE_META,
  PLACE_LISTED_HANDLES_META,
  type PlaceHandleMeta,
} from "@outer/gate/contracts/place-server"
import { Effect, Schema } from "effect"

type BrowserToolContent =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image"
      readonly data: string
      readonly mimeType: string
    }
  | {
      readonly type: "resource"
      readonly resource: {
        readonly uri: string
        readonly mimeType: string
        readonly blob: string
      }
    }

type BrowserSnapshotStructured = TypingPage & {
  readonly tabId: string
  readonly title: string
  readonly openTabs: ReadonlyArray<{
    readonly tabId: string
    readonly url: string
  }>
  fileChooser?: string
  readonly accessibilityTree: string
  readonly visibleText: string
  console?: ReadonlyArray<string>
  failedRequests?: ReadonlyArray<string>
}

type BrowserToolResult =
  | ReadonlyArray<BrowserToolContent>
  | {
      readonly content: ReadonlyArray<BrowserToolContent>
      readonly structuredContent?: BrowserSnapshotStructured
      readonly _meta?: {
        readonly [PLACE_HANDLE_META]?: PlaceHandleMeta
        readonly [PLACE_LISTED_HANDLES_META]?: readonly string[]
      }
    }

type BrowserToolAnswer = Effect.Effect<BrowserToolResult, BrowserToolError>

type BrowserToolArguments = Schema.Schema.Type<typeof Schema.JsonObject>

type BrowserTool = {
  readonly descriptor: ManagedMcpServerTool
  readonly run: (
    browsers: TaskBrowsers,
    call: BrowserCall,
    args: BrowserToolArguments,
  ) => BrowserToolAnswer
}

const browserTool = <A, I>(
  spec: BrowserToolSpec<A, I>,
  run: (
    browsers: TaskBrowsers,
    call: BrowserCall,
    args: A,
  ) => BrowserToolAnswer,
): BrowserTool => {
  const decode = Schema.decodeUnknownEffect(spec.schema)
  return {
    descriptor: spec.descriptor,
    run: (browsers, call, args) =>
      decode(args).pipe(
        Effect.mapError(
          (issue) => new BrowserToolError({ message: issue.toString().trim() }),
        ),
        Effect.flatMap((decoded) => run(browsers, call, decoded)),
      ),
  }
}

const text = (value: string): ReadonlyArray<BrowserToolContent> => [
  { type: "text", text: value },
]

const listedTabs = (tabs: ReadonlyArray<BrowserTab>) => ({
  [PLACE_LISTED_HANDLES_META]: tabs.map((tab) => tab.id),
})

const tabLine = (tab: BrowserTab) => `${tab.id}: ${tab.page.url()}`

const tail = <A>(entries: ReadonlyArray<A>) => entries.slice(-DIAGNOSTIC_TAIL)

const quoted = (value: string) => JSON.stringify(value.slice(0, 500))

const dialogLine = (tab: BrowserTab) =>
  tab.dialog === undefined
    ? undefined
    : `A ${tab.dialog.type()} dialog is open in ${tab.id}: ${quoted(tab.dialog.message())}${tab.dialog.type() === "prompt" ? ` (default ${quoted(tab.dialog.defaultValue())})` : ""}. The page answers nothing else until it is answered with browser_dialog.`

const pickerLine = (tab: BrowserTab) =>
  tab.fileChooser === undefined
    ? undefined
    : `A file picker is open in ${tab.id}${tab.fileChooser.isMultiple() ? " for several files" : ""}. Answer it with browser_upload.`

const describeTab = (
  browsers: TaskBrowsers,
  tab: BrowserTab,
  includeImage: boolean,
) =>
  Effect.gen(function* () {
    const dialog = dialogLine(tab)
    if (dialog !== undefined) {
      const tabs = browsers.tabsOf(tab.taskId)
      return {
        _meta: listedTabs(tabs),
        content: text(
          [
            `Tab: ${tab.id}`,
            `URL: ${tab.page.url()}`,
            `Open tabs:\n${tabs.map(tabLine).join("\n")}`,
            dialog,
          ].join("\n\n"),
        ),
      }
    }
    const snapshot = yield* readSnapshot(tab.page)
    const tabs = browsers.tabsOf(tab.taskId)
    const consoleTail = tail(tab.console)
    const networkTail = tail(
      tab.network.filter(
        (entry) => entry.status === null || entry.status >= 400,
      ),
    )
    const picker = pickerLine(tab)
    const header = [
      `Tab: ${tab.id}`,
      `URL: ${snapshot.url}`,
      `Title: ${snapshot.title}`,
      `Open tabs:\n${tabs.map(tabLine).join("\n")}`,
      ...[picker].filter((line) => line !== undefined),
    ].join("\n\n")
    const consoleLines = consoleTail.map(
      (entry) => `[${entry.level}] ${entry.text}`,
    )
    const networkLines = networkTail.map(
      (entry) =>
        `${entry.method} ${entry.url} ${entry.status ?? entry.failure}`,
    )
    const content: Array<BrowserToolContent> = [
      {
        type: "text",
        text: boundSnapshot(header, [
          {
            name: "accessibility tree",
            heading: "Accessibility tree (use [ref=...] values as ref):",
            body: snapshot.accessibilityTree,
            keep: "start",
          },
          {
            name: "visible text",
            heading: "Visible text:",
            body: snapshot.visibleText,
            keep: "start",
          },
          {
            name: "console",
            heading: `Console (latest ${consoleTail.length}):`,
            body: consoleLines.join("\n"),
            keep: "end",
          },
          {
            name: "failed requests",
            heading: `Failed requests (latest ${networkTail.length}):`,
            body: networkLines.join("\n"),
            keep: "end",
          },
        ]),
      },
    ]
    if (includeImage) {
      const image = yield* captureScreenshot(tab.page)
      content.push({
        type: "image",
        data: image.toString("base64"),
        mimeType: "image/png",
      })
    }
    const typingPage = yield* readTypingPage(
      tab.page,
      snapshot.accessibilityTree,
    )
    const boundedTree = snapshot.accessibilityTree.slice(0, 10_000)
    const boundedText = snapshot.visibleText.slice(
      0,
      Math.max(2_000, 18_000 - boundedTree.length),
    )
    const structuredContent: BrowserSnapshotStructured = {
      ...typingPage,
      tabId: tab.id,
      title: snapshot.title,
      openTabs: tabs.map((candidate) => ({
        tabId: candidate.id,
        url: candidate.page.url(),
      })),
      accessibilityTree: boundedTree,
      visibleText: boundedText,
    }
    if (picker !== undefined) structuredContent.fileChooser = picker
    if (consoleLines.length > 0)
      structuredContent.console = consoleLines.map((line) => line.slice(0, 500))
    if (networkLines.length > 0)
      structuredContent.failedRequests = networkLines.map((line) =>
        line.slice(0, 500),
      )
    return {
      content,
      structuredContent,
      _meta: listedTabs(tabs),
    }
  })

const acknowledge = (tab: BrowserTab, action: string) =>
  text(
    [
      `${action} in ${tab.id} (${tab.page.url()}).`,
      dialogLine(tab) ??
        pickerLine(tab) ??
        "Take a browser_snapshot to see the page.",
    ].join(" "),
  )

const withTab = (
  browsers: TaskBrowsers,
  call: BrowserCall,
  tabId: string | undefined,
  program: (tab: BrowserTab) => BrowserToolAnswer,
) => browsers.find(call, tabId).pipe(Effect.flatMap(program))

const onPage = <A>(
  browsers: TaskBrowsers,
  call: BrowserCall,
  tabId: string | undefined,
  run: (tab: BrowserTab) => Effect.Effect<A, BrowserToolError>,
  answer: (tab: BrowserTab, value: A) => BrowserToolResult,
) =>
  withTab(browsers, call, tabId, (tab) =>
    Effect.gen(function* () {
      const open = dialogLine(tab)
      if (open !== undefined)
        return yield* new BrowserToolError({ message: open })
      const outcome = yield* Effect.raceFirst(
        run(tab).pipe(Effect.map((value) => ({ value }))),
        dialogOpens(tab.page),
      )
      return outcome === "dialog"
        ? acknowledge(tab, "A dialog opened")
        : answer(tab, outcome.value)
    }),
  )

const UPLOAD_MAX_BYTES = 50 * 1024 * 1024

const mimeTypeOf = (name: string) =>
  Bun.file(name).type.split(";")[0] || "application/octet-stream"

const uploadFiles = (call: BrowserCall, paths: ReadonlyArray<string>) =>
  attempt(async () => {
    const files = await Promise.all(
      paths.map(async (path) => {
        const buffer = await call.readTaskFile(path)
        if (buffer.byteLength > UPLOAD_MAX_BYTES)
          throw new BrowserToolError({
            message: `${path} is over ${UPLOAD_MAX_BYTES / 1024 / 1024} MiB, so nothing was uploaded.`,
          })
        const name = path.slice(path.lastIndexOf("/") + 1)
        return { name, mimeType: mimeTypeOf(name), buffer }
      }),
    )
    const total = files.reduce((sum, file) => sum + file.buffer.byteLength, 0)
    if (total > UPLOAD_MAX_BYTES)
      throw new BrowserToolError({
        message: `These files come to ${total} bytes, over ${UPLOAD_MAX_BYTES / 1024 / 1024} MiB, so nothing was uploaded.`,
      })
    return files
  })

const sizeOf = (
  args: Schema.Schema.Type<typeof browserToolSpecs.resize.schema>,
) => {
  if (
    args.mode === "freeform" &&
    args.width !== undefined &&
    args.height !== undefined
  )
    return { width: args.width, height: args.height }
  if (args.mode !== "preset" || args.preset === undefined) return VIEWPORT
  const preset = VIEWPORT_PRESETS[args.preset]
  return args.orientation === "landscape"
    ? { width: preset.height, height: preset.width }
    : preset
}

const describeStatus = (
  browsers: TaskBrowsers,
  call: BrowserCall,
  tabId: string | undefined,
) =>
  Effect.gen(function* () {
    const tabs =
      tabId === undefined
        ? yield* browsers.list(call)
        : [yield* browsers.find(call, tabId)]
    if (tabs.length === 0)
      return text(
        "This Task has no open browser tab. Open one with browser_open.",
      )
    const lines = yield* Effect.forEach(tabs, (tab) =>
      Effect.gen(function* () {
        const state =
          tab.dialog === undefined
            ? yield* readPageState(tab.page).pipe(
                Effect.orElseSucceed(() => null),
              )
            : null
        const size = tab.page.viewportSize()
        const details = [
          size === null ? undefined : `viewport ${size.width}x${size.height}`,
          state === null
            ? undefined
            : state.readyState === "complete"
              ? "loaded"
              : `loading (${state.readyState})`,
          tab.recording === undefined
            ? undefined
            : `recording for ${Math.round((Date.now() - tab.recording.startedAt) / 1000)}s`,
          dialogLine(tab),
          pickerLine(tab),
        ].filter((detail) => detail !== undefined)
        return [
          `${tab.id}: ${tab.page.url()}${state === null ? "" : ` ${quoted(state.title)}`}`,
          ...details.map((detail) => `  ${detail}`),
        ].join("\n")
      }),
    )
    return {
      _meta: listedTabs(tabs),
      content: text(
        [
          `This Task's browser tabs (${tabs.length} of at most ${TASK_TAB_LIMIT}); the newest is used when a call names no tab:`,
          ...lines,
        ].join("\n"),
      ),
    }
  })

export const browserTools: ReadonlyArray<BrowserTool> = [
  browserTool(browserToolSpecs.open, (browsers, call, args) =>
    browsers.open(call, args.url).pipe(
      Effect.flatMap((tab) =>
        describeTab(browsers, tab, false).pipe(
          Effect.map((view) => ({
            ...view,
            _meta: {
              ...view._meta,
              [PLACE_HANDLE_META]: { id: tab.id, action: "create" as const },
            },
          })),
        ),
      ),
    ),
  ),
  browserTool(browserToolSpecs.navigate, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        args.url === undefined
          ? browsers
              .history(tab, args.action ?? "reload")
              .pipe(Effect.as(`Went ${args.action ?? "reload"}`))
          : browsers
              .navigate(tab, args.url)
              .pipe(
                Effect.map(
                  (status) =>
                    `Loaded ${args.url}${status === null ? "" : ` with status ${status}`}`,
                ),
              ),
      (tab, action) => acknowledge(tab, action),
    ),
  ),
  browserTool(browserToolSpecs.snapshot, (browsers, call, args) =>
    withTab(browsers, call, args.tabId, (tab) =>
      describeTab(browsers, tab, args.includeImage === true),
    ),
  ),
  browserTool(browserToolSpecs.click, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        click(tab.page, {
          ref: args.ref,
          button: args.button ?? "left",
          doubleClick: args.doubleClick === true,
        }),
      (tab) => acknowledge(tab, `Clicked ${args.ref}`),
    ),
  ),
  browserTool(browserToolSpecs.type, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        type(tab.page, {
          ref: args.ref,
          text: args.text,
          clear: args.clear === true,
          submit: args.submit === true,
        }),
      (tab) => acknowledge(tab, "Typed"),
    ),
  ),
  browserTool(browserToolSpecs.press, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) => press(tab.page, args.key),
      (tab) => acknowledge(tab, `Pressed ${args.key}`),
    ),
  ),
  browserTool(browserToolSpecs.hover, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) => hover(tab.page, args.ref),
      (tab) => acknowledge(tab, `Hovered ${args.ref}`),
    ),
  ),
  browserTool(browserToolSpecs.scroll, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        scroll(tab.page, {
          ref: args.ref,
          deltaX: args.deltaX ?? 0,
          deltaY: args.deltaY ?? 0,
        }),
      (tab) => acknowledge(tab, "Scrolled"),
    ),
  ),
  browserTool(browserToolSpecs.evaluate, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        evaluate(tab.page, {
          expression: args.expression,
          timeoutMs: args.timeoutMs ?? 15_000,
        }),
      (_tab, value) => text(value),
    ),
  ),
  browserTool(browserToolSpecs.waitFor, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        waitFor(tab.page, {
          text: args.text,
          textGone: args.textGone,
          urlIncludes: args.urlIncludes,
          ref: args.ref,
          timeoutMs: args.timeoutMs ?? 15_000,
        }),
      (tab) => acknowledge(tab, "Waited"),
    ),
  ),
  browserTool(browserToolSpecs.status, (browsers, call, args) =>
    describeStatus(browsers, call, args.tabId),
  ),
  browserTool(browserToolSpecs.dialog, (browsers, call, args) =>
    withTab(browsers, call, args.tabId, (tab) =>
      Effect.gen(function* () {
        const dialog = tab.dialog
        if (dialog === undefined)
          return yield* new BrowserToolError({
            message: `No dialog is open in ${tab.id}.`,
          })
        const kind = dialog.type()
        yield* answerDialog(dialog, {
          accept: args.action === "accept",
          promptText: args.promptText,
        })
        if (tab.dialog === dialog) tab.dialog = undefined
        return acknowledge(
          tab,
          `${args.action === "accept" ? "Accepted" : "Dismissed"} the ${kind} dialog`,
        )
      }),
    ),
  ),
  browserTool(browserToolSpecs.select, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) => selectOption(tab.page, { ref: args.ref, values: args.values }),
      (tab, chosen) =>
        acknowledge(
          tab,
          `Chose ${chosen.map(quoted).join(", ") || "nothing"} in ${args.ref}`,
        ),
    ),
  ),
  browserTool(browserToolSpecs.drag, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) => drag(tab.page, { source: args.source, target: args.target }),
      (tab) => acknowledge(tab, `Dragged ${args.source} onto ${args.target}`),
    ),
  ),
  browserTool(browserToolSpecs.upload, (browsers, call, args) =>
    onPage(
      browsers,
      call,
      args.tabId,
      (tab) =>
        Effect.gen(function* () {
          const files = yield* uploadFiles(call, args.paths)
          if (args.ref !== undefined) {
            yield* setInputFiles(tab.page, { ref: args.ref, files })
            return `Set ${files.length} file(s) on ${args.ref}`
          }
          const chooser = tab.fileChooser
          if (chooser === undefined)
            return yield* new BrowserToolError({
              message: `No file picker is open in ${tab.id}. Click the control that opens it first, or give the ref of an <input type=file>.`,
            })
          yield* answerFileChooser(chooser, files)
          if (tab.fileChooser === chooser) tab.fileChooser = undefined
          return files.length === 0
            ? "Cancelled the file picker"
            : `Gave the file picker ${files.length} file(s)`
        }),
      (tab, action) => acknowledge(tab, action),
    ),
  ),
  browserTool(browserToolSpecs.resize, (browsers, call, args) =>
    withTab(browsers, call, args.tabId, (tab) => {
      const size = sizeOf(args)
      return resizeViewport(tab.page, size).pipe(
        Effect.as(
          acknowledge(
            tab,
            `Resized the viewport to ${size.width}x${size.height}`,
          ),
        ),
      )
    }),
  ),
  browserTool(browserToolSpecs.recordingStart, (browsers, call, args) =>
    withTab(browsers, call, args.tabId, (tab) =>
      Effect.gen(function* () {
        if (tab.recording !== undefined)
          return yield* new BrowserToolError({
            message: `${tab.id} is already recording. Stop it with browser_recording_stop.`,
          })
        if (tab.dialog !== undefined)
          return yield* new BrowserToolError({ message: dialogLine(tab) ?? "" })
        const recording = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const started = yield* restore(
              attempt(() =>
                startRecording(tab.page, browsers.recordingContext(call)),
              ),
            ).pipe(Effect.onInterrupt(() => Effect.void))
            if (
              tab.recording !== undefined ||
              !browsers.tabsOf(call.taskId).includes(tab)
            ) {
              yield* attempt(() => stopRecording(started, false)).pipe(
                Effect.ignore,
              )
              return yield* new BrowserToolError({
                message: `${tab.id} changed while the recording started, so it was not started.`,
              })
            }
            tab.recording = started
            return started
          }),
        )
        void recording
        return text(
          `Recording ${tab.id} (${tab.page.url()}). Stop it with browser_recording_stop to keep the video.`,
        )
      }),
    ),
  ),
  browserTool(browserToolSpecs.recordingStop, (browsers, call, args) =>
    withTab(browsers, call, args.tabId, (tab) =>
      Effect.gen(function* () {
        const recording = tab.recording
        if (recording === undefined)
          return yield* new BrowserToolError({
            message: `${tab.id} is not recording. Start one with browser_recording_start.`,
          })
        tab.recording = undefined
        const video = yield* attempt(() =>
          stopRecording(recording, tab.dialog === undefined),
        )
        const extension = video.mimeType === "video/mp4" ? "mp4" : "webm"
        const stamp = new Date(recording.startedAt)
          .toISOString()
          .replace(/[:.]/gu, "-")
        const content: ReadonlyArray<BrowserToolContent> = [
          {
            type: "text",
            text: `Recorded ${tab.id} for ${video.seconds}s: ${video.bytes.byteLength} bytes of ${video.mimeType}.`,
          },
          {
            type: "resource",
            resource: {
              uri: `outer-browser:/recordings/browser-${tab.id}-${stamp}.${extension}`,
              mimeType: video.mimeType,
              blob: video.bytes.toString("base64"),
            },
          },
        ]
        return content
      }),
    ),
  ),
  browserTool(browserToolSpecs.close, (browsers, call, args) =>
    browsers.closeTab(call, args.tabId).pipe(
      Effect.map((tabId) => ({
        content: text(`Closed ${tabId}.`),
        _meta: { [PLACE_HANDLE_META]: { id: tabId, action: "close" as const } },
      })),
    ),
  ),
]

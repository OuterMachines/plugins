import {
  BrowserToolError,
  type ConsoleEntry,
  type NetworkEntry,
  attempt,
  NAVIGATION_TIMEOUT_MS,
  pushBounded,
} from "#browser/page"
import { discardRecording, type TabRecording } from "#browser/recording"
import { Clock, Effect, Fiber, Semaphore } from "effect"
import type {
  Browser,
  BrowserContext,
  BrowserType,
  Dialog,
  FileChooser,
  Page,
} from "playwright-core"

export const TASK_TAB_LIMIT = 8
const INSTANCE_TAB_LIMIT = 32
const IDLE_TAB_MS = 30 * 60 * 1000
const SWEEP_INTERVAL = "1 minute"

export type TaskEgress = {
  readonly proxy: string
  readonly authorityFile: string | undefined
  readonly authority: string | undefined
}

export type BrowserRuntime = {
  readonly chromium: BrowserType
  readonly executable: string
}

export type BrowserCall = {
  readonly taskId: string
  readonly egress: TaskEgress | undefined
  readonly runtime: () => Promise<BrowserRuntime>
  readonly readTaskFile: (path: string) => Promise<Buffer>
}

export type BrowserTarget = {
  readonly args: ReadonlyArray<string>
  readonly environment: () => Promise<Readonly<Record<string, string>>>
  readonly trust: (
    authorityFiles: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<string>>
}

const TRUSTED_AUTHORITY_LIMIT = 16

export type BrowserTab = {
  readonly id: string
  readonly taskId: string
  readonly page: Page
  readonly createdAt: number
  usedAt: number
  readonly console: Array<ConsoleEntry>
  readonly network: Array<NetworkEntry>
  dialog: Dialog | undefined
  fileChooser: FileChooser | undefined
  recording: TabRecording | undefined
}

type TaskBrowser = {
  readonly taskId: string
  readonly context: Promise<BrowserContext>
  readonly identity: Promise<ChromeIdentity | null>
  readonly tabs: Map<string, BrowserTab>
  readonly proxy: string | undefined
  readonly authorityDigest: string | undefined
  readonly browser: Promise<Browser>
  opening: number
}

const proxyOf = (proxy: string) => {
  const url = new URL(proxy)
  return {
    server: `${url.protocol}//${url.host}`,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    bypass: "<-loopback>",
  }
}

export const VIEWPORT = { width: 1280, height: 800 }

const platformName = () =>
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "linux"
      ? "Linux"
      : process.platform === "win32"
        ? "Windows"
        : "Unknown"

const chromeIdentity = (headlessUserAgent: string) => {
  const version = /HeadlessChrome\/((\d+)[\d.]*)/.exec(headlessUserAgent)
  const fullVersion = version?.[1]
  const major = version?.[2]
  if (!version || !fullVersion || !major) return null
  const brands = (names: (value: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ]
  const majorBrands = brands((value) => value)
  return {
    userAgent: headlessUserAgent.replace(version[0], `Chrome/${major}.0.0.0`),
    brandsHeader: majorBrands
      .map((entry) => `"${entry.brand}";v="${entry.version}"`)
      .join(", "),
    userAgentMetadata: {
      brands: majorBrands,
      fullVersionList: brands((value) =>
        value === major ? fullVersion : `${value}.0.0.0`,
      ),
      platform: platformName(),
      platformVersion: "",
      architecture: process.arch.startsWith("arm") ? "arm" : "x86",
      bitness: process.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  }
}

type ChromeIdentity = NonNullable<ReturnType<typeof chromeIdentity>>

const readChromeIdentity = async (browser: Browser) => {
  const cdp = await browser.newBrowserCDPSession()
  try {
    const { userAgent } = await cdp.send("Browser.getVersion")
    return chromeIdentity(userAgent)
  } finally {
    await cdp.detach().catch(() => {})
  }
}

const chromeContextOptions = (identity: ChromeIdentity | null) =>
  identity === null
    ? {}
    : {
        userAgent: identity.userAgent,
        extraHTTPHeaders: { "sec-ch-ua": identity.brandsHeader },
      }

const presentAsChromeWhileOpen = async (
  page: Page,
  identity: ChromeIdentity,
) => {
  const pageSession = await page.context().newCDPSession(page)
  await pageSession.send("Emulation.setUserAgentOverride", {
    userAgent: identity.userAgent,
    userAgentMetadata: identity.userAgentMetadata,
  })
}

const MISSING_LIBRARY = /error while loading shared libraries: ([^:\s]+)/u
const NO_USABLE_SANDBOX = "No usable sandbox"

const launchFailure = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause)
  const library = MISSING_LIBRARY.exec(message)?.[1]
  if (library !== undefined)
    return new BrowserToolError({
      message: `Chrome's headless shell cannot start on this computer because the system library ${library} is missing. Install the package that provides ${library} with this computer's package manager, then try again.`,
    })
  if (message.includes(NO_USABLE_SANDBOX))
    return new BrowserToolError({
      message:
        "Chrome's headless shell cannot start its sandbox on this computer, which blocks the user namespaces it needs, as Ubuntu 23.10 and later do with AppArmor. Run the Task in the sandboxed Local Computer place, where Outer's sandbox stands in for Chrome's, or allow unprivileged user namespaces on this computer.",
    })
  return cause
}

const launchBrowser = async (
  target: BrowserTarget,
  runtime: BrowserRuntime,
  authorityFiles: ReadonlyArray<string>,
) =>
  runtime.chromium.launch({
    headless: true,
    executablePath: runtime.executable,
    args: [
      "--disable-gpu",
      "--disable-blink-features=AutomationControlled",
      ...target.args,
      ...(await target.trust(authorityFiles)),
    ],
    ignoreDefaultArgs: ["--enable-automation"],
    chromiumSandbox: process.getuid?.() !== 0,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value] as const],
        ),
      ),
      ...(await target.environment()),
    },
  })

export type TaskBrowsers = ReturnType<typeof createTaskBrowsers>

export const createTaskBrowsers = (target: BrowserTarget) => {
  const tasks = new Map<string, TaskBrowser>()
  const instances = new Map<string | undefined, Promise<Browser>>()
  let closed = false
  let sweeper: Fiber.Fiber<unknown> | undefined

  const authorityFileOf = async (egress: TaskEgress | undefined) => {
    if (egress?.authority === undefined) return egress?.authorityFile
    const digest = new Bun.CryptoHasher("sha256")
      .update(egress.authority)
      .digest("hex")
    const file = `${process.env.TMPDIR ?? "/tmp"}/outer-browser-authority-${digest}.pem`
    await Bun.write(file, egress.authority)
    return file
  }

  const authorityOf = (egress: TaskEgress | undefined) =>
    attempt(async () => {
      const file = await authorityFileOf(egress)
      if (file === undefined) return undefined
      const digest = new Bun.CryptoHasher("sha256")
        .update(await Bun.file(file).bytes())
        .digest("hex")
      return { digest, file }
    })

  const forgetTask = (task: TaskBrowser) => {
    if (tasks.get(task.taskId) === task) tasks.delete(task.taskId)
    task.tabs.clear()
  }

  const sharedBrowser = (
    call: BrowserCall,
    authority: { digest: string; file: string } | undefined,
  ) => {
    const key = authority?.digest
    const existing = instances.get(key)
    if (existing) return existing
    const launched = call
      .runtime()
      .then((runtime) =>
        launchBrowser(
          target,
          runtime,
          authority === undefined ? [] : [authority.file],
        ),
      )
      .catch((cause: unknown) => {
        throw launchFailure(cause)
      })
      .then((started) => {
        started.on("disconnected", () => {
          if (instances.get(key) === launched) instances.delete(key)
          for (const task of Array.from(tasks.values()))
            if (task.browser === launched) forgetTask(task)
        })
        return started
      })
    instances.set(key, launched)
    void launched.catch(() => {
      if (instances.get(key) === launched) instances.delete(key)
    })
    startSweeping()
    return launched
  }

  const startSweeping = () => {
    if (sweeper !== undefined) return
    sweeper = Effect.runFork(
      Effect.sleep(SWEEP_INTERVAL).pipe(
        Effect.andThen(sweep),
        Effect.repeat({ until: () => instances.size === 0 }),
        Effect.ensuring(Effect.sync(() => (sweeper = undefined))),
      ),
    )
  }

  const tabCount = () =>
    [...tasks.values()].reduce(
      (count, task) => count + task.tabs.size + task.opening,
      0,
    )

  const taskBrowser = (
    call: BrowserCall,
    authority: { digest: string; file: string } | undefined,
  ) => {
    const proxy = call.egress?.proxy
    const shared = sharedBrowser(call, authority)
    const identity = shared.then(readChromeIdentity).catch(() => null)
    const context = Promise.all([shared, identity]).then(
      ([started, presented]) =>
        started.newContext({
          viewport: VIEWPORT,
          deviceScaleFactor: 1,
          ...chromeContextOptions(presented),
          ...(proxy === undefined ? {} : { proxy: proxyOf(proxy) }),
        }),
    )
    const created: TaskBrowser = {
      taskId: call.taskId,
      context,
      identity,
      tabs: new Map(),
      proxy,
      authorityDigest: authority?.digest,
      browser: shared,
      opening: 0,
    }
    tasks.set(call.taskId, created)
    void context.then(
      (opened) => opened.on("close", () => forgetTask(created)),
      () => forgetTask(created),
    )
    return created
  }

  const closeTask = (taskId: string) =>
    attempt(async () => {
      const task = tasks.get(taskId)
      if (task === undefined) return
      forgetTask(task)
      const context = await task.context.catch(() => undefined)
      await context?.close().catch(() => {})
    })

  const forgetTab = (tab: BrowserTab) => {
    const recording = tab.recording
    tab.recording = undefined
    if (recording !== undefined) void discardRecording(recording)
    const task = tasks.get(tab.taskId)
    if (task === undefined || task.tabs.get(tab.id) !== tab) return
    task.tabs.delete(tab.id)
  }

  const watch = (tab: BrowserTab, task: TaskBrowser) => {
    const { page } = tab
    page.on("console", (message) =>
      pushBounded(tab.console, {
        level: message.type(),
        text: message.text().slice(0, 2_000),
        at: new Date().toISOString(),
      }),
    )
    page.on("pageerror", (error) =>
      pushBounded(tab.console, {
        level: "pageerror",
        text: error.message.slice(0, 2_000),
        at: new Date().toISOString(),
      }),
    )
    page.on("response", (response) =>
      pushBounded(tab.network, {
        method: response.request().method(),
        url: response.url().slice(0, 2_048),
        status: response.status(),
        failure: null,
        at: new Date().toISOString(),
      }),
    )
    page.on("requestfailed", (request) =>
      pushBounded(tab.network, {
        method: request.method(),
        url: request.url().slice(0, 2_048),
        status: null,
        failure: request.failure()?.errorText ?? "failed",
        at: new Date().toISOString(),
      }),
    )
    page.on("dialog", (dialog) => {
      tab.dialog = dialog
    })
    page.on("filechooser", (chooser) => {
      tab.fileChooser = chooser
    })
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) tab.fileChooser = undefined
    })
    page.on("close", () => forgetTab(tab))
    page.on("crash", () => void page.close().catch(() => {}))
    page.on("popup", (popup) => void adoptPopup(task, popup))
  }

  const register = async (task: TaskBrowser, page: Page) => {
    const identity = await task.identity
    if (identity !== null)
      await presentAsChromeWhileOpen(page, identity).catch(() => {})
    const now = Date.now()
    const tab: BrowserTab = {
      id: `tab-${crypto.randomUUID()}`,
      taskId: task.taskId,
      page,
      createdAt: now,
      usedAt: now,
      console: [],
      network: [],
      dialog: undefined,
      fileChooser: undefined,
      recording: undefined,
    }
    task.tabs.set(tab.id, tab)
    watch(tab, task)
    return tab
  }

  const atLimit = (task: TaskBrowser) =>
    task.tabs.size + task.opening >= TASK_TAB_LIMIT ||
    tabCount() >= INSTANCE_TAB_LIMIT

  const adoptPopup = async (task: TaskBrowser, popup: Page) => {
    if (closed || tasks.get(task.taskId) !== task || atLimit(task)) {
      await popup.close().catch(() => {})
      return
    }
    task.opening += 1
    try {
      const registered = await register(task, popup)
      if (closed || tasks.get(task.taskId) !== task) {
        task.tabs.delete(registered.id)
        await popup.close().catch(() => {})
      }
    } finally {
      task.opening -= 1
    }
  }

  const open = (call: BrowserCall, url: string | undefined) =>
    Effect.gen(function* () {
      if (closed)
        return yield* new BrowserToolError({
          message: "The browser is shut down.",
        })
      const task = yield* currentContext(call, { open: true })
      if (atLimit(task))
        return yield* new BrowserToolError({
          message: `Too many browser tabs are open (${TASK_TAB_LIMIT} per Task, ${INSTANCE_TAB_LIMIT} in all). Close one with browser_close or reuse an open tab.`,
        })
      task.opening += 1
      const tab = yield* attempt(async () => {
        const context = await task.context
        const page = await context.newPage()
        return register(task, page)
      }).pipe(Effect.ensuring(Effect.sync(() => (task.opening -= 1))))
      if (url !== undefined) yield* navigate(tab, url)
      return tab
    })

  const contextLock = Effect.runSync(Semaphore.make(1))

  const currentContext = (
    call: BrowserCall,
    requested: { open: true } | { tabId: string | undefined },
  ) =>
    contextLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = tasks.get(call.taskId)
        if (!existing && "tabId" in requested)
          return yield* new BrowserToolError({
            message:
              requested.tabId === undefined
                ? "This Task has no open browser tab. Open one with browser_open."
                : `This Task's browser tab ${requested.tabId} is no longer available in this Place.`,
          })
        const authority = yield* authorityOf(call.egress)
        if (existing) {
          if (
            existing.proxy === call.egress?.proxy &&
            existing.authorityDigest === authority?.digest
          )
            return existing
          yield* closeTask(call.taskId)
          return yield* new BrowserToolError({
            message:
              "This Task's browser session ended because its web access changed. Open a new tab explicitly.",
          })
        }
        if (!instances.has(authority?.digest) && instances.size > 0) {
          yield* closeUnused
          if (instances.size >= TRUSTED_AUTHORITY_LIMIT)
            return yield* new BrowserToolError({
              message:
                "Too many separate browser sessions are active. Close unused tabs before opening another one.",
            })
        }
        return taskBrowser(call, authority)
      }),
    )

  const navigate = (tab: BrowserTab, url: string) =>
    attempt(async () => {
      tab.usedAt = Date.now()
      const response = await tab.page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      })
      return response?.status() ?? null
    })

  const history = (tab: BrowserTab, action: "back" | "forward" | "reload") =>
    attempt(async () => {
      tab.usedAt = Date.now()
      const options = {
        waitUntil: "domcontentloaded" as const,
        timeout: NAVIGATION_TIMEOUT_MS,
      }
      const response =
        action === "back"
          ? await tab.page.goBack(options)
          : action === "forward"
            ? await tab.page.goForward(options)
            : await tab.page.reload(options)
      return response?.status() ?? null
    })

  const tabsOf = (taskId: string) =>
    [...(tasks.get(taskId)?.tabs.values() ?? [])].sort(
      (left, right) => left.createdAt - right.createdAt,
    )

  const list = (call: BrowserCall) =>
    Effect.gen(function* () {
      if (!tasks.has(call.taskId)) return []
      yield* currentContext(call, { tabId: undefined })
      return tabsOf(call.taskId)
    })

  const find = (call: BrowserCall, tabId: string | undefined) =>
    Effect.gen(function* () {
      yield* currentContext(call, { tabId })
      const taskId = call.taskId
      const tabs = tabsOf(taskId)
      const tab =
        tabId === undefined
          ? tabs.at(-1)
          : tabs.find((candidate) => candidate.id === tabId)
      if (tab === undefined)
        return yield* new BrowserToolError({
          message:
            tabId === undefined
              ? "This Task has no open browser tab. Open one with browser_open."
              : `This Task has no browser tab ${tabId}. Open tabs: ${tabs.map((candidate) => candidate.id).join(", ") || "none"}.`,
        })
      tab.usedAt = yield* Clock.currentTimeMillis
      return tab
    })

  const closeTab = (call: BrowserCall, tabId: string | undefined) =>
    Effect.gen(function* () {
      const tab = yield* find(call, tabId)
      forgetTab(tab)
      yield* attempt(() => tab.page.close())
      if (tabsOf(call.taskId).length === 0) yield* closeTask(call.taskId)
      return tab.id
    })

  const recordingContext = (call: BrowserCall) => async () => {
    const existing = tasks.get(call.taskId)
    if (!existing)
      throw new BrowserToolError({
        message: "The tab's browser session ended before recording.",
      })
    return (await existing.browser).newContext()
  }

  const closeUnused = Effect.gen(function* () {
    for (const [key, shared] of instances) {
      if ([...tasks.values()].some((task) => task.browser === shared)) continue
      instances.delete(key)
      yield* attempt(async () => {
        const started = await shared.catch(() => undefined)
        await started?.close()
      }).pipe(Effect.ignore)
    }
  })

  const sweep = Effect.gen(function* () {
    const cutoff = (yield* Clock.currentTimeMillis) - IDLE_TAB_MS
    for (const task of Array.from(tasks.values())) {
      for (const tab of Array.from(task.tabs.values())) {
        if (tab.usedAt >= cutoff) continue
        forgetTab(tab)
        yield* attempt(() => tab.page.close()).pipe(Effect.ignore)
      }
      if (task.tabs.size === 0 && task.opening === 0)
        yield* closeTask(task.taskId).pipe(Effect.ignore)
    }
    yield* closeUnused
  })

  const dispose = Effect.gen(function* () {
    closed = true
    if (sweeper !== undefined) yield* Fiber.interrupt(sweeper)
    for (const taskId of Array.from(tasks.keys()))
      yield* closeTask(taskId).pipe(Effect.ignore)
    yield* closeUnused
  })

  return {
    open,
    navigate,
    history,
    find,
    tabsOf,
    list,
    closeTab,
    recordingContext,
    closeTask,
    sweep,
    dispose,
  }
}

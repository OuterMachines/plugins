import { Data, Effect, Schema } from "effect"
import type { Dialog, FileChooser, Locator, Page } from "playwright-core"

const SNAPSHOT_LIMIT = 20_000
const DIAGNOSTIC_LIMIT = 200
export const DIAGNOSTIC_TAIL = 20
const EVALUATION_LIMIT = 20_000
const ACTION_TIMEOUT_MS = 15_000
export const NAVIGATION_TIMEOUT_MS = 30_000

const STALE_REF =
  "That element ref is stale or unknown. Take a fresh browser_snapshot and use a ref from it."

export class BrowserToolError extends Data.TaggedError("BrowserToolError")<{
  readonly message: string
}> {}

export type ConsoleEntry = {
  readonly level: string
  readonly text: string
  readonly at: string
}

export type NetworkEntry = {
  readonly method: string
  readonly url: string
  readonly status: number | null
  readonly failure: string | null
  readonly at: string
}

type PageSnapshot = {
  readonly url: string
  readonly title: string
  readonly visibleText: string
  readonly accessibilityTree: string
}

export const pushBounded = <A>(buffer: Array<A>, entry: A) => {
  buffer.push(entry)
  if (buffer.length > DIAGNOSTIC_LIMIT)
    buffer.splice(0, buffer.length - DIAGNOSTIC_LIMIT)
}

const firstLine = (cause: Error) =>
  cause.message.split("\n")[0] ?? cause.message

const toBrowserError = (cause: Error) => {
  if (cause instanceof BrowserToolError) return cause
  if (cause.name === "TimeoutError")
    return new BrowserToolError({ message: firstLine(cause) })
  if (/aria-ref|ref=|Unknown engine/i.test(cause.message))
    return new BrowserToolError({
      message: STALE_REF,
    })
  if (/not an <input>|not editable|not an editable/i.test(cause.message))
    return new BrowserToolError({
      message: "The target is not an editable field.",
    })
  return new BrowserToolError({ message: firstLine(cause) })
}

export const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      toBrowserError(
        cause instanceof Error ? cause : new Error("The browser call failed."),
      ),
  })

const VISIBLE_TEXT_SCRIPT = `(() => ({
  url: location.href,
  title: document.title,
  visibleText: document.body ? document.body.innerText : "",
}))()`

const PageDocumentSchema = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  visibleText: Schema.String,
})

const decodeDocument = Schema.decodeUnknownEffect(PageDocumentSchema)

const SNAPSHOT_URL_LIMIT = 2_048
const SNAPSHOT_TITLE_LIMIT = 500
const SNAPSHOT_HEADER_LIMIT = 4_096

export const readSnapshot = (page: Page) =>
  Effect.gen(function* () {
    const [document, tree] = yield* Effect.all(
      [
        attempt(
          (signal) =>
            new Promise((resolve, reject) => {
              let timer: ReturnType<typeof setTimeout> | undefined
              const onAbort = () => {
                clearTimeout(timer)
                reject(new Error("The snapshot read was cancelled."))
              }
              if (signal.aborted) {
                onAbort()
                return
              }
              signal.addEventListener("abort", onAbort, { once: true })
              timer = setTimeout(() => {
                signal.removeEventListener("abort", onAbort)
                reject(
                  new BrowserToolError({
                    message: `The page did not report its document within ${ACTION_TIMEOUT_MS}ms.`,
                  }),
                )
              }, ACTION_TIMEOUT_MS)
              page
                .evaluate(VISIBLE_TEXT_SCRIPT)
                .then((value) => {
                  clearTimeout(timer)
                  signal.removeEventListener("abort", onAbort)
                  resolve(value)
                })
                .catch((cause) => {
                  clearTimeout(timer)
                  signal.removeEventListener("abort", onAbort)
                  reject(cause)
                })
            }),
        ).pipe(
          Effect.flatMap(decodeDocument),
          Effect.mapError(
            (cause) =>
              new BrowserToolError({
                message:
                  cause instanceof BrowserToolError
                    ? cause.message
                    : "The page did not report its document.",
              }),
          ),
        ),
        attempt(() =>
          page.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS }),
        ),
      ],
      { concurrency: "unbounded" },
    )
    const snapshot: PageSnapshot = {
      url: document.url.slice(0, SNAPSHOT_URL_LIMIT),
      title: document.title.slice(0, SNAPSHOT_TITLE_LIMIT),
      visibleText: document.visibleText,
      accessibilityTree: tree,
    }
    return snapshot
  })

type SnapshotPart = {
  readonly name: string
  readonly heading: string
  readonly body: string
  readonly keep: "start" | "end"
}

const renderSnapshot = (
  header: string,
  parts: ReadonlyArray<SnapshotPart>,
  bodies: ReadonlyArray<string>,
) =>
  [
    header,
    ...parts.flatMap((part, index) => {
      const body = bodies[index] ?? ""
      return body.length === 0 ? [] : [`${part.heading}\n${body}`]
    }),
  ].join("\n\n")

const keptPart = (part: SnapshotPart, body: string, length: number) =>
  part.keep === "start"
    ? body.slice(0, length)
    : body.slice(body.length - length)

export const boundSnapshot = (
  rawHeader: string,
  parts: ReadonlyArray<SnapshotPart>,
) => {
  const header =
    rawHeader.length > SNAPSHOT_HEADER_LIMIT
      ? `${rawHeader.slice(0, SNAPSHOT_HEADER_LIMIT)}…`
      : rawHeader
  const bodies = parts.map((part) => part.body)
  const omitted: Array<string> = []
  for (const index of [...parts.keys()].reverse()) {
    const over = renderSnapshot(header, parts, bodies).length - SNAPSHOT_LIMIT
    const part = parts[index]
    const body = bodies[index] ?? ""
    if (over <= 0 || part === undefined || body.length === 0) continue
    const length = Math.max(0, body.length - over)
    bodies[index] = keptPart(part, body, length)
    omitted.push(
      length === 0
        ? `the ${part.name}`
        : `${body.length - length} characters of the ${part.name}`,
    )
  }
  const rendered = renderSnapshot(header, parts, bodies)
  return omitted.length === 0
    ? rendered
    : `${rendered}\n\nThis snapshot is bounded to ${SNAPSHOT_LIMIT} characters and left out ${omitted.join(", ")}. Read more with browser_evaluate.`
}

export const captureScreenshot = (page: Page) =>
  attempt(() => page.screenshot({ type: "png", timeout: ACTION_TIMEOUT_MS }))

const TYPING_ROLE_PATTERN =
  /^\s*- (?:textbox|searchbox|spinbutton|combobox)\b.*\[ref=([A-Za-z0-9]+)\]/gmu
const MAIN_FRAME_REF_PATTERN = /^e\d+$/u
const TYPING_REFS_LIMIT = 64

export const readTypingPage = (page: Page, tree: string) =>
  attempt(async () => {
    const refs = [
      ...new Set(
        Array.from(tree.matchAll(TYPING_ROLE_PATTERN), (match) => match[1]),
      ),
    ]
      .filter((ref): ref is string => ref !== undefined)
      .slice(0, TYPING_REFS_LIMIT)
    const elements = await Promise.all(
      refs.map(async (ref) => {
        const locator = refLocator(page, ref)
        const [node, type] = await Promise.all([
          locator.evaluate((element) => element.localName, undefined, {
            timeout: ACTION_TIMEOUT_MS,
          }),
          locator.getAttribute("type", { timeout: ACTION_TIMEOUT_MS }),
        ]).catch(() => ["", null] as const)
        return {
          ref,
          node,
          label: type === null ? null : `type=${type}`,
          frame: MAIN_FRAME_REF_PATTERN.test(ref) ? "main" : "frame",
        }
      }),
    )
    return {
      url: page.url(),
      refs: elements.filter((element) => element.node.length > 0),
    }
  })

const refLocator = (page: Page, ref: string): Locator =>
  page.locator(
    `aria-ref=${ref
      .trim()
      .replace(/^\[?ref=/, "")
      .replace(/\]$/, "")}`,
  )

const existingRef = async (page: Page, ref: string) => {
  const locator = refLocator(page, ref)
  if ((await locator.count().catch(() => 0)) === 0)
    throw new BrowserToolError({ message: STALE_REF })
  return locator
}

export const click = (
  page: Page,
  input: {
    readonly ref: string
    readonly button: "left" | "right" | "middle"
    readonly doubleClick: boolean
  },
) =>
  attempt(async () => {
    const locator = await existingRef(page, input.ref)
    let onDialog = () => {}
    const dialogOpened = new Promise<"dialog">((resolve) => {
      onDialog = () => resolve("dialog")
      page.once("dialog", onDialog)
    })
    const clicked = locator.click({
      button: input.button,
      clickCount: input.doubleClick ? 2 : 1,
      timeout: ACTION_TIMEOUT_MS,
    })
    try {
      if ((await Promise.race([clicked, dialogOpened])) === "dialog")
        void clicked.catch(() => {})
    } finally {
      page.off("dialog", onDialog)
    }
  })

export const type = (
  page: Page,
  input: {
    readonly ref: string | undefined
    readonly text: string
    readonly clear: boolean
    readonly submit: boolean
  },
) =>
  attempt(async () => {
    const target =
      input.ref === undefined
        ? page.locator("*:focus").last()
        : await existingRef(page, input.ref)
    const editable =
      (input.ref !== undefined || (await target.count()) > 0) &&
      (await target.isEditable({ timeout: ACTION_TIMEOUT_MS }))
    if (!editable)
      throw new BrowserToolError({
        message:
          "The target is not an enabled text field, so no text was typed.",
      })
    if (input.clear) {
      await target.fill(input.text, { timeout: ACTION_TIMEOUT_MS })
    } else {
      await target.focus({ timeout: ACTION_TIMEOUT_MS })
      await page.keyboard.insertText(input.text)
    }
    if (input.submit) await page.keyboard.press("Enter")
  })

export const press = (page: Page, key: string) =>
  attempt(() => page.keyboard.press(key))

export const hover = (page: Page, ref: string) =>
  attempt(async () =>
    (await existingRef(page, ref)).hover({ timeout: ACTION_TIMEOUT_MS }),
  )

export const scroll = (
  page: Page,
  input: {
    readonly ref: string | undefined
    readonly deltaX: number
    readonly deltaY: number
  },
) =>
  attempt(async () => {
    if (input.ref === undefined) {
      await page.evaluate(`scrollBy(${input.deltaX}, ${input.deltaY})`)
      return
    }
    await (
      await existingRef(page, input.ref)
    ).evaluate(
      (element, delta) => element.scrollBy(delta.x, delta.y),
      { x: input.deltaX, y: input.deltaY },
      { timeout: ACTION_TIMEOUT_MS },
    )
  })

export const evaluate = (
  page: Page,
  input: { readonly expression: string; readonly timeoutMs: number },
) =>
  Effect.gen(function* () {
    const cdp = yield* attempt(() => page.context().newCDPSession(page))
    const result = yield* attempt(async (signal) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const expired = new Promise<never>((_, reject) => {
        onAbort = () => {
          void cdp.send("Runtime.terminateExecution").catch(() => {})
          reject(
            new BrowserToolError({
              message: "Evaluation was cancelled and stopped.",
            }),
          )
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener("abort", onAbort, { once: true })
        timer = setTimeout(() => {
          void cdp.send("Runtime.terminateExecution").catch(() => {})
          reject(
            new BrowserToolError({
              message: `Evaluation did not finish within ${input.timeoutMs}ms and was stopped.`,
            }),
          )
        }, input.timeoutMs)
      })
      const evaluation = cdp.send("Runtime.evaluate", {
        expression: input.expression,
        awaitPromise: true,
        returnByValue: true,
      })
      void evaluation.catch(() => {})
      return Promise.race([evaluation, expired]).finally(() => {
        clearTimeout(timer)
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
        void cdp.detach().catch(() => {})
      })
    })
    if (result.exceptionDetails !== undefined)
      return yield* new BrowserToolError({
        message:
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      })
    const value =
      "value" in result.result
        ? result.result.value
        : (result.result.description ?? null)
    const serialized = JSON.stringify(value ?? null) ?? "null"
    if (serialized.length > EVALUATION_LIMIT)
      return yield* new BrowserToolError({
        message: `The evaluation result is ${serialized.length} characters; the limit is ${EVALUATION_LIMIT}. Return less.`,
      })
    return serialized
  })

const WAIT_POLL_MS = 100

export const waitFor = (
  page: Page,
  input: {
    readonly text: string | undefined
    readonly textGone: string | undefined
    readonly urlIncludes: string | undefined
    readonly ref: string | undefined
    readonly timeoutMs: number
  },
) =>
  attempt(async (signal) => {
    const deadline = Date.now() + input.timeoutMs
    const bodyIncludes = (text: string) =>
      page
        .evaluate(
          `(document.body ? document.body.innerText : "").includes(${JSON.stringify(text)})`,
        )
        .then((found) => found === true)
        .catch(() => false)
    const checks: Array<() => Promise<boolean>> = []
    const { text, textGone, urlIncludes, ref } = input
    if (ref !== undefined)
      checks.push(
        async () =>
          (await refLocator(page, ref)
            .count()
            .catch(() => 0)) > 0,
      )
    if (text !== undefined) checks.push(() => bodyIncludes(text))
    if (textGone !== undefined)
      checks.push(async () => !(await bodyIncludes(textGone)))
    if (urlIncludes !== undefined)
      checks.push(async () => page.url().includes(urlIncludes))
    if (checks.length === 0) {
      const waitEnd = Math.min(deadline, Date.now() + 10_000)
      while (!signal.aborted && Date.now() < waitEnd) {
        await page.waitForTimeout(Math.min(WAIT_POLL_MS, waitEnd - Date.now()))
      }
      return
    }
    for (;;) {
      if (signal.aborted) {
        throw new BrowserToolError({ message: "Wait was cancelled." })
      }
      const results = await Promise.all(checks.map((check) => check()))
      if (results.every(Boolean)) return
      if (signal.aborted) {
        throw new BrowserToolError({ message: "Wait was cancelled." })
      }
      if (Date.now() >= deadline)
        throw new BrowserToolError({
          message: `Waited ${input.timeoutMs}ms without every condition holding.`,
        })
      await page.waitForTimeout(WAIT_POLL_MS)
    }
  })

export const selectOption = (
  page: Page,
  input: { readonly ref: string; readonly values: ReadonlyArray<string> },
) =>
  attempt(async () =>
    (await existingRef(page, input.ref)).selectOption([...input.values], {
      timeout: ACTION_TIMEOUT_MS,
    }),
  )

export const drag = (
  page: Page,
  input: { readonly source: string; readonly target: string },
) =>
  attempt(async () => {
    const source = await existingRef(page, input.source)
    const target = await existingRef(page, input.target)
    await source.dragTo(target, { timeout: ACTION_TIMEOUT_MS })
  })

type UploadFile = {
  readonly name: string
  readonly mimeType: string
  readonly buffer: Buffer
}

export const setInputFiles = (
  page: Page,
  input: { readonly ref: string; readonly files: ReadonlyArray<UploadFile> },
) =>
  attempt(async () =>
    (await existingRef(page, input.ref)).setInputFiles([...input.files], {
      timeout: ACTION_TIMEOUT_MS,
    }),
  )

export const answerFileChooser = (
  chooser: FileChooser,
  files: ReadonlyArray<UploadFile>,
) => attempt(() => chooser.setFiles([...files], { timeout: ACTION_TIMEOUT_MS }))

export const answerDialog = (
  dialog: Dialog,
  input: { readonly accept: boolean; readonly promptText: string | undefined },
) =>
  attempt(() =>
    input.accept ? dialog.accept(input.promptText) : dialog.dismiss(),
  )

export const resizeViewport = (
  page: Page,
  size: { readonly width: number; readonly height: number },
) => attempt(() => page.setViewportSize(size))

const PAGE_STATE_TIMEOUT_MS = 2_000

export const readPageState = (page: Page) =>
  attempt(async () => {
    const read = page
      .evaluate("({ title: document.title, readyState: document.readyState })")
      .catch(() => null)
    const settled = await Promise.race([
      read,
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), PAGE_STATE_TIMEOUT_MS),
      ),
    ])
    const state = Schema.decodeUnknownOption(
      Schema.Struct({ title: Schema.String, readyState: Schema.String }),
    )(settled)
    return state._tag === "Some" ? state.value : null
  })

export const dialogOpens = (page: Page) =>
  Effect.callback<"dialog">((resume) => {
    const opened = () => resume(Effect.succeed("dialog" as const))
    page.once("dialog", opened)
    return Effect.sync(() => {
      page.off("dialog", opened)
    })
  })

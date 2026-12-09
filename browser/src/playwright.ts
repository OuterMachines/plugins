import { BrowserToolError } from "#browser/page"
import { Effect } from "effect"
import type * as Playwright from "playwright-core"

const loaded = new Map<string, Promise<typeof Playwright>>()

export const importPlaywright = (path: string) =>
  Effect.tryPromise({
    try: () => {
      const cached = loaded.get(path)
      if (cached !== undefined) return cached
      const loading: Promise<typeof Playwright> = import(
        Bun.pathToFileURL(path).href
      )
      loaded.set(path, loading)
      void loading.catch(() => loaded.delete(path))
      return loading
    },
    catch: (cause) =>
      new BrowserToolError({
        message: `Playwright did not load from ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  }).pipe(Effect.map((playwright) => playwright.chromium))

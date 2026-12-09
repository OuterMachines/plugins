import { createHash, X509Certificate } from "node:crypto"
import {
  McpRuntimePackResultSchema,
  RUNTIME_PACK_MCP_METHOD,
} from "@outer/gate/contracts/mcp"
import { Effect, Schema } from "effect"
import { BrowserToolError } from "#browser/page"
import { importPlaywright } from "#browser/playwright"
import {
  HEADLESS_SHELL_ENTRYPOINT,
  HEADLESS_SHELL_PACK_ID,
  PLAYWRIGHT_ENTRYPOINT,
  PLAYWRIGHT_PACK_ID,
} from "#browser/runtime-packs"
import { type BrowserHostAsk, runBrowserServer } from "#browser/server"

const decodeLocation = Schema.decodeUnknownEffect(McpRuntimePackResultSchema)

const locate = (
  ask: BrowserHostAsk,
  callId: string,
  pack: { readonly packId: string; readonly entrypoint: string },
) =>
  ask(RUNTIME_PACK_MCP_METHOD, { callId, ...pack }).pipe(
    Effect.flatMap(decodeLocation),
    Effect.map((location) => location.path),
    Effect.mapError(
      (cause) =>
        new BrowserToolError({
          message: `The browser's ${pack.packId} runtime pack is not ready on this computer: ${cause.message}`,
        }),
    ),
  )

const authorityKeyHash = async (authorityFile: string) =>
  createHash("sha256")
    .update(
      new X509Certificate(
        await Bun.file(authorityFile).bytes(),
      ).publicKey.export({ type: "spki", format: "der" }),
    )
    .digest("base64")

const trustAuthorities = async (authorityFiles: ReadonlyArray<string>) =>
  authorityFiles.length === 0
    ? []
    : [
        `--ignore-certificate-errors-spki-list=${(await Promise.all(authorityFiles.map(authorityKeyHash))).join(",")}`,
      ]

const confinedArgs =
  process.env.OUTER_EXEC_MCP_CONFINED === "1" ? ["--no-sandbox"] : []

const platformArgs =
  process.platform === "linux" ? ["--disable-dev-shm-usage"] : []

export const hostBrowserServer = runBrowserServer({
  target: {
    args: [...confinedArgs, ...platformArgs],
    environment: () => Promise.resolve({}),
    trust: trustAuthorities,
  },
  runtime: (ask, callId) =>
    Effect.all({
      chromium: locate(ask, callId, {
        packId: PLAYWRIGHT_PACK_ID,
        entrypoint: PLAYWRIGHT_ENTRYPOINT,
      }).pipe(Effect.flatMap(importPlaywright)),
      executable: locate(ask, callId, {
        packId: HEADLESS_SHELL_PACK_ID,
        entrypoint: HEADLESS_SHELL_ENTRYPOINT,
      }),
    }),
})

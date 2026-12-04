import { runtimePackNpmPins } from "#browser/playwright-pins"
import headlessShellProvision from "#browser-packs/headless-shell.json"
import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const BROWSER_PLUGIN_ID = "browser"
export const PLAYWRIGHT_PACK_ID = "browser.playwright"
export const PLAYWRIGHT_ENTRYPOINT = "playwright"
export const HEADLESS_SHELL_PACK_ID = "browser.headless-shell"
export const HEADLESS_SHELL_ENTRYPOINT = "chrome-headless-shell"

const playwrightTargets: ReadonlyArray<RuntimePackProvisionTarget> = [
  { platform: "darwin", architecture: "arm64", compatibilityTier: "native" },
  { platform: "darwin", architecture: "x64", compatibilityTier: "native" },
  { platform: "darwin", architecture: "x64", compatibilityTier: "baseline" },
  { platform: "linux", architecture: "arm64", compatibilityTier: "native" },
  { platform: "linux", architecture: "x64", compatibilityTier: "native" },
  { platform: "linux", architecture: "x64", compatibilityTier: "baseline" },
]

const playwrightTarget = (target: RuntimePackProvisionTarget) => {
  const pinned = runtimePackNpmPins.package
  return {
    target,
    source: {
      kind: "npm-package" as const,
      packageName: pinned.packageName,
      version: runtimePackNpmPins.version,
      integrity: pinned.integrity,
      tarballSha256: pinned.tarballSha256,
      bytes: pinned.bytes,
    },
    files: pinned.files,
    entrypoints: [
      {
        name: PLAYWRIGHT_ENTRYPOINT,
        path: "index.js",
        kind: "module" as const,
      },
    ],
    totalBytes: pinned.totalBytes,
  }
}

export const playwrightPackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: PLAYWRIGHT_PACK_ID,
    version: runtimePackNpmPins.version,
    provider: { providerId: BROWSER_PLUGIN_ID },
    managedTargets: playwrightTargets.map(playwrightTarget),
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Outer downloads Playwright for the browser tools.",
      instructions: `Allow Outer to download playwright-core ${runtimePackNpmPins.version} from npm for this computer, then recheck Runtime Pack convergence.`,
      documentationUrl: "https://playwright.dev/docs/library",
    },
    dependencies: [],
    revoked: false,
  }),
)

export const headlessShellPackProvision = Effect.runSync(
  validateRuntimePackProvision(headlessShellProvision),
)

export const browserRuntimePacks = [
  {
    packId: PLAYWRIGHT_PACK_ID,
    versionRange: `^${playwrightPackProvision.version}`,
    entrypoint: PLAYWRIGHT_ENTRYPOINT,
  },
  {
    packId: HEADLESS_SHELL_PACK_ID,
    versionRange: `^${headlessShellPackProvision.version}`,
    entrypoint: HEADLESS_SHELL_ENTRYPOINT,
  },
]

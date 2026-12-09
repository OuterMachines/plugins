import {
  compareRuntimePackSemver,
  parseRuntimePackSemver,
} from "@outer/services/runtime-executable"
import { Data, Schema } from "effect"
import { runtimePackNpmPins } from "#codex/runtime-pack-pins"

export const CODEX_HARNESS_ID = "codex"
export const CODEX_VERSION_FLOOR = "0.156.1"
export const CODEX_PINNED_VERSION = runtimePackNpmPins.version
export const CODEX_VERSION_CEILING: string | null = null
function versionRequirement(floor: string, ceiling: string | null) {
  return ceiling === null ? `>=${floor}` : `>=${floor} <${ceiling}`
}

export const CODEX_VERSION_REQUIREMENT = versionRequirement(
  CODEX_VERSION_FLOOR,
  CODEX_VERSION_CEILING,
)

const CodexVersionSchema = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
  ),
)

function parseCodexVersion(value: string) {
  if (!Schema.is(CodexVersionSchema)(value)) return null
  const release = parseRuntimePackSemver(value.split(/[-+]/u)[0] ?? "")
  if (release === null) return null
  return { release, prerelease: value.split("+")[0]?.includes("-") === true }
}

type HarnessVersionUnsupportedReason =
  | "below_floor"
  | "not_yet_supported"
  | "unparseable"
  | "protocol_mismatch"

export class HarnessVersionUnsupported extends Data.TaggedError(
  "HarnessVersionUnsupported",
)<{
  readonly harnessId: string
  readonly reason: HarnessVersionUnsupportedReason
  readonly observedVersion: string | null
  readonly floor: string
  readonly ceiling: string | null
  readonly title: string
  readonly message: string
  readonly detail?: string
}> {}

type HarnessVersionUnsupportedCopy = {
  readonly title: string
  readonly message: string
}

function describeObserved(observedVersion: string | null) {
  return observedVersion === null || observedVersion.trim() === ""
    ? "This Codex"
    : `Codex ${observedVersion.trim()}`
}

function codexVersionUnsupportedCopy(input: {
  readonly reason: HarnessVersionUnsupportedReason
  readonly observedVersion: string | null
  readonly ceiling?: string | null
}): HarnessVersionUnsupportedCopy {
  const observed = describeObserved(input.observedVersion)
  const ceiling =
    input.ceiling === undefined ? CODEX_VERSION_CEILING : input.ceiling
  switch (input.reason) {
    case "below_floor":
      return {
        title: "Codex needs an update",
        message: `${observed} is older than Codex ${CODEX_VERSION_FLOOR}, the oldest version Outer works with. Update Codex, then try again.`,
      }
    case "not_yet_supported":
      return {
        title: "This Codex is too new for Outer",
        message: `${observed} is newer than Outer supports yet. Update Outer, or use Codex older than ${ceiling ?? "the newest release"}.`,
      }
    case "unparseable":
      return {
        title: "Codex version unreadable",
        message: `Outer could not read which version of Codex is installed${input.observedVersion?.trim() ? ` (it reported "${input.observedVersion.trim()}")` : ""}. Reinstall Codex, then try again.`,
      }
    case "protocol_mismatch":
      return {
        title: "Codex and Outer disagree",
        message: `${observed} answered in a way this version of Outer does not understand. Update Outer and Codex, then try again.`,
      }
  }
  return input.reason satisfies never
}

export function codexVersionUnsupported(input: {
  readonly reason: HarnessVersionUnsupportedReason
  readonly observedVersion: string | null
  readonly detail?: string
  readonly ceiling?: string | null
}) {
  const copy = codexVersionUnsupportedCopy(input)
  return new HarnessVersionUnsupported({
    harnessId: CODEX_HARNESS_ID,
    reason: input.reason,
    observedVersion: input.observedVersion,
    floor: CODEX_VERSION_FLOOR,
    ceiling:
      input.ceiling === undefined ? CODEX_VERSION_CEILING : input.ceiling,
    title: copy.title,
    message: copy.message,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
  })
}

export function classifyCodexVersion(
  observedVersion: string,
  versionCeiling: string | null = CODEX_VERSION_CEILING,
): HarnessVersionUnsupportedReason | null {
  const observed = parseCodexVersion(observedVersion.trim())
  const floor = parseRuntimePackSemver(CODEX_VERSION_FLOOR)
  if (observed === null || floor === null) return "unparseable"
  const comparedToFloor = compareRuntimePackSemver(observed.release, floor)
  if (comparedToFloor < 0 || (comparedToFloor === 0 && observed.prerelease))
    return "below_floor"
  const ceiling =
    versionCeiling === null ? null : parseRuntimePackSemver(versionCeiling)
  return ceiling !== null &&
    compareRuntimePackSemver(observed.release, ceiling) >= 0
    ? "not_yet_supported"
    : null
}

const codexProtocolErrorCodes: ReadonlySet<number> = new Set([-32_601, -32_602])

export function isCodexProtocolErrorCode(code: number | undefined) {
  return code !== undefined && codexProtocolErrorCodes.has(code)
}

export function codexProtocolMismatch(input: {
  readonly observedVersion: string | null
  readonly detail: string
}) {
  return codexVersionUnsupported({
    reason: "protocol_mismatch",
    observedVersion: input.observedVersion,
    detail: input.detail,
  })
}

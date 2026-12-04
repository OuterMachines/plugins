import {
  compareRuntimePackSemver,
  parseRuntimePackSemver,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"
import { ExecutorRefusal } from "@outer/processor/executor"

const OPENCODE_VERSION_FLOOR = "2.0.0"
export const OPENCODE_VERSION_REQUIREMENT = `>=${OPENCODE_VERSION_FLOOR}`

export function requireOpenCodeVersion(observed: string) {
  const version = parseRuntimePackSemver(observed.trim())
  const floor = parseRuntimePackSemver(OPENCODE_VERSION_FLOOR)
  if (version === null || floor === null)
    return Effect.fail(
      new ExecutorRefusal({
        code: "opencode_version_unreadable",
        message: `Outer could not read which OpenCode this is (it reported "${observed.trim()}"), so it does not run it.`,
      }),
    )
  return compareRuntimePackSemver(version, floor) < 0
    ? Effect.fail(
        new ExecutorRefusal({
          code: "opencode_version_unsupported",
          message: `OpenCode ${observed.trim()} is older than OpenCode 2, the first version Outer runs; install OpenCode 2 or later.`,
        }),
      )
    : Effect.succeed(observed.trim())
}

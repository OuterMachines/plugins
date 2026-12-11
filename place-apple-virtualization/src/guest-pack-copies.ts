import {
  copyExecGuestPacks,
  execScriptGuestPackRunner,
  type ExecGuestPackCopyExchange,
  type ExecGuestPackCopyTarget,
} from "@outer/exec-server"
import { type ExecScriptAttach } from "@outermachines/visor/agent/script"
import { RUNTIME_PACK_GUEST_COPY_ROOTS } from "@outer/gate/contracts/runtime-packs"
import type { PlaceGuestPackCopy } from "@outer/services/place"
import { Effect } from "effect"

export const APPLE_MACOS_GUEST_EXEC_RUNTIME_ROOT =
  "/private/var/lib/outer/exec-fence.json.runtime"

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export const appleGuestPackCopyTarget = (
  runtimeRoot: string,
): ExecGuestPackCopyTarget => ({
  roots: RUNTIME_PACK_GUEST_COPY_ROOTS,
  staged: [
    `staged="$(ps -axww -o uid=,command= | awk '$1 == 0 { cid = 0; for (i = 3; i <= NF; i++) if ($i == "--cid") cid = 1; if (cid) for (i = 3; i < NF; i++) if ($i == "--state-path") { print $(i + 1); exit } }')"`,
    `case "$staged" in /private/var/lib/outer/*) staged="$staged.runtime" ;; *) staged=${quote(runtimeRoot)} ;; esac`,
  ],
  into: "the VM",
  lockFolders: true,
})

export const copyAppleGuestPacks = <E>(input: {
  readonly copies: ReadonlyArray<PlaceGuestPackCopy>
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly processIdPrefix: string
  readonly runtimeRoot: string
  readonly exchange: ExecGuestPackCopyExchange<E>
  readonly attach: ExecScriptAttach
}) =>
  copyExecGuestPacks({
    copies: input.copies,
    target: appleGuestPackCopyTarget(input.runtimeRoot),
    fence: input.fence,
    processIdPrefix: input.processIdPrefix,
    exchange: input.exchange,
    run: execScriptGuestPackRunner(input),
  }).pipe(Effect.withSpan("AppleVirtualizationTaskPlace.copyGuestPacks"))

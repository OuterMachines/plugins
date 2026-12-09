import {
  makeVmSetupSectionLog,
  runVmSetupSections,
  VM_SETUP_HARNESS_INSTALLS_TIMEOUT_MS,
  withVmSetupEgress,
  writeVmSetupHarnessInstalls,
  type VmSetupExecServer,
} from "@outer/exec-server"
import {
  quiesceExecScripts,
  runExecScript,
} from "@outermachines/visor/agent/script"
import {
  VM_SETUP_HARNESS_INSTALLS_MAX_BYTES,
  VM_SETUP_HARNESS_INSTALLS_PATH,
  VmSetupHarnessInstallsDocumentSchema,
  vmSetupSectionLabel,
  type VmSetupFailedSection,
  type VmSetupHarnessInstall,
} from "@outer/gate/contracts/vm-setup"
import {
  placeError,
  type PlaceExecEgress,
  type PlaceVmSetup,
  type VmSetupPlan,
  vmSetupOutputTail,
  vmSetupPackageCacheProxy,
} from "@outer/services/place"
import { Clock, Effect, Option, Ref, Schema } from "effect"
import type {
  AppleVirtualizationPackCacheHit,
  AppleVirtualizationSetupSnapshotKey,
} from "#apple-virtualization/pack-cache"
import type { AppleVirtualizationNetworkMode } from "@outermachines/visor/apple/protocol"

export const APPLE_VM_SETUP_SECTION_TIMEOUT_MS = 1_800_000
export const APPLE_VM_BOOT_SECTION_TIMEOUT_MS = 300_000
export const APPLE_VM_SETUP_QUIESCE_GRACE_MS = 10_000
export const APPLE_VM_SETUP_DEADLINE_MARGIN_MS = 60_000

export type AppleVmSetupBuild =
  | {
      readonly _tag: "ready"
      readonly builtAtEpochMs: number
      readonly harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>
      readonly published: Option.Option<AppleVirtualizationPackCacheHit>
      readonly log: { readonly log: string; readonly logTruncated: boolean }
    }
  | {
      readonly _tag: "failed" | "deadline"
      readonly section: VmSetupFailedSection
      readonly log: { readonly log: string; readonly logTruncated: boolean }
    }

export const buildAppleVmSetupSnapshot = (input: {
  readonly plan: VmSetupPlan
  readonly execServer: VmSetupExecServer
  readonly setupEgress: PlaceExecEgress | undefined
  readonly processIdPrefix: string
  readonly deadlineEpochMs: number
  readonly installRuntime: Effect.Effect<void, Error>
  readonly capture: (
    harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>,
  ) => Effect.Effect<Option.Option<AppleVirtualizationPackCacheHit>>
}) =>
  Effect.gen(function* () {
    const log = makeVmSetupSectionLog(input.setupEgress?.environment ?? [])
    const outcome = yield* withVmSetupEgress({
      egress: input.setupEgress,
      execServer: input.execServer,
      commandPrefix: input.processIdPrefix,
      run: runVmSetupSections({
        packageCacheProxy: vmSetupPackageCacheProxy(input.setupEgress),
        sections: input.plan.setupSections,
        execServer: input.execServer,
        log,
        processIdPrefix: input.processIdPrefix,
        sectionTimeoutMs: APPLE_VM_SETUP_SECTION_TIMEOUT_MS,
        deadlineEpochMs: input.deadlineEpochMs,
      }),
    })
    if (outcome._tag !== "completed")
      return {
        _tag: outcome._tag,
        section: outcome.section,
        log: log.finish(),
      } satisfies AppleVmSetupBuild
    yield* input.installRuntime.pipe(
      Effect.mapError((cause) =>
        placeError({
          code: "launch_failed",
          message: `The VM setup could not copy the Gateway's runtime into its VM: ${cause.message.slice(0, 512)}`,
          retryable: true,
          cause,
        }),
      ),
    )
    const stopped = yield* quiesceExecScripts({
      fence: input.execServer.fence,
      commandId: `${input.processIdPrefix}:quiesce`,
      graceMs: APPLE_VM_SETUP_QUIESCE_GRACE_MS,
      exchange: input.execServer.exchangeScript,
    })
    log.append(
      `==> setup stopped ${String(stopped.terminated)} processes (${String(stopped.killed)} killed) and synced the disk\n`,
    )
    const published = yield* input.capture(outcome.harnessInstalls)
    log.append(
      Option.isSome(published)
        ? `==> setup snapshot ${published.value.cacheRef} saved\n`
        : "==> setup snapshot was not saved; the next VM runs setup again\n",
    )
    const builtAtEpochMs = yield* Clock.currentTimeMillis
    return {
      _tag: "ready",
      builtAtEpochMs,
      harnessInstalls: outcome.harnessInstalls,
      published,
      log: log.finish(),
    } satisfies AppleVmSetupBuild
  })

export const runAppleVmBootSections = (input: {
  readonly plan: VmSetupPlan
  readonly execServer: VmSetupExecServer
  readonly environment: ReadonlyArray<{
    readonly name: string
    readonly value: string
  }>
  readonly processIdPrefix: string
  readonly deadlineEpochMs: number
}) =>
  Effect.gen(function* () {
    const log = makeVmSetupSectionLog(input.environment)
    const outcome = yield* runVmSetupSections({
      sections: input.plan.bootSections,
      execServer: input.execServer,
      log,
      processIdPrefix: input.processIdPrefix,
      sectionTimeoutMs: APPLE_VM_BOOT_SECTION_TIMEOUT_MS,
      deadlineEpochMs: input.deadlineEpochMs,
    })
    return { outcome, log: log.finish() }
  })

export const renderAppleVmHarnessInstallsReadScript = () =>
  [
    "set -euo pipefail",
    `if [ -f '${VM_SETUP_HARNESS_INSTALLS_PATH}' ]; then head -c ${String(VM_SETUP_HARNESS_INSTALLS_MAX_BYTES + 1)} '${VM_SETUP_HARNESS_INSTALLS_PATH}'; fi`,
    "",
  ].join("\n")

const decodeHarnessInstallsDocument = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VmSetupHarnessInstallsDocumentSchema),
  { onExcessProperty: "error" },
)

export const readAppleVmHarnessInstalls = (input: {
  readonly execServer: VmSetupExecServer
  readonly processId: string
  readonly deadlineEpochMs: number
}) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const timeoutMs = Math.min(
      VM_SETUP_HARNESS_INSTALLS_TIMEOUT_MS,
      input.deadlineEpochMs - now,
    )
    const failure = (reason: string) =>
      placeError({
        code: "launch_failed",
        message: `VM setup could not read the harnesses this Task place's disk records: ${reason}`,
      })
    if (timeoutMs < 1)
      return yield* Effect.fail(failure("no time left before the deadline."))
    const decoder = new TextDecoder()
    let text = ""
    let received = 0
    const outcome = yield* runExecScript({
      fence: input.execServer.fence,
      processId: input.processId,
      script: renderAppleVmHarnessInstallsReadScript(),
      timeoutMs,
      exchange: input.execServer.exchangeScript,
      attach: input.execServer.attachScript,
      onOutput: (stream, bytes) =>
        Effect.sync(() => {
          if (stream !== "stdout") return
          received += bytes.byteLength
          if (received <= VM_SETUP_HARNESS_INSTALLS_MAX_BYTES)
            text += decoder.decode(bytes, { stream: true })
        }),
    }).pipe(Effect.mapError((cause) => failure(cause.message.slice(0, 1024))))
    if (outcome.timedOut || outcome.exitCode !== 0)
      return yield* Effect.fail(
        failure(
          outcome.timedOut
            ? "the script did not finish in time."
            : `the script exited with ${String(outcome.exitCode)}.`,
        ),
      )
    if (received > VM_SETUP_HARNESS_INSTALLS_MAX_BYTES)
      return yield* Effect.fail(failure("the record is too large."))
    if (received === 0) return null
    const document = yield* decodeHarnessInstallsDocument(
      text + decoder.decode(),
    ).pipe(Effect.mapError(() => failure("the record is malformed.")))
    return { planDigest: document.planDigest, installs: document.installs }
  })

export const appleVmSetupFailureMessage = (
  code: "vm_setup_failed" | "vm_boot_failed",
  section: VmSetupFailedSection,
  log: string,
) =>
  `${code}: ${section.phase} section ${vmSetupSectionLabel(section)} ${section.timedOut ? "timed out" : `exited with ${section.exitCode === null ? "no exit code" : String(section.exitCode)}`}.${vmSetupOutputTail(log)}`

export const APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE =
  "vm_setup_unavailable: the sealed VM template's exec server cannot run VM setup or boot sections; re-seal the template to use VM setup."

export const appleVmSetupDeadlineMessage = (section: VmSetupFailedSection) =>
  `VM ${section.phase} section ${vmSetupSectionLabel(section)} was still running at the launch deadline; nothing was saved and the next Task or the background prebuild runs setup again.`

export const makeApplePlacePreparation = (input: {
  readonly setup: PlaceVmSetup | undefined
  readonly plan: VmSetupPlan | undefined
  readonly launchId: string
  readonly coldBoot: boolean
  readonly fromTemplate: boolean
  readonly execScripts: boolean
  readonly deadlineEpochMs: number
  readonly execServer: VmSetupExecServer
  readonly onSnapshot: Effect.Effect<
    Option.Option<
      Pick<
        AppleVirtualizationPackCacheHit,
        "cacheRef" | "createdAtEpochMs" | "harnessInstalls"
      >
    >
  >
  readonly installRuntime: Effect.Effect<void, Error>
  readonly capture: (
    harnessInstalls: ReadonlyArray<VmSetupHarnessInstall>,
  ) => Effect.Effect<Option.Option<AppleVirtualizationPackCacheHit>>
  readonly publishHarnessInstalls?: boolean
  readonly startTaskEgress: Effect.Effect<void, Error> | undefined
  readonly taskEgressEnvironment: ReadonlyArray<{
    readonly name: string
    readonly value: string
  }>
  readonly runBoot?: boolean
}) =>
  Effect.gen(function* () {
    const setupDone = yield* Ref.make(false)
    const bootDone = yield* Ref.make(false)
    const plan = input.plan
    const setup = input.setup
    const failed = (
      code: "vm_setup_failed" | "vm_boot_failed",
      section: VmSetupFailedSection,
      log: string,
    ) =>
      placeError({
        code: "launch_failed",
        message: appleVmSetupFailureMessage(code, section, log),
      })
    const deadline = (section: VmSetupFailedSection) =>
      placeError({
        code: "launch_failed",
        message: appleVmSetupDeadlineMessage(section),
        retryable: true,
      })
    const requireExecScripts = Effect.gen(function* () {
      if (
        input.execScripts ||
        plan === undefined ||
        setup === undefined ||
        plan.setupSections.length + plan.bootSections.length === 0
      )
        return
      yield* setup.report({
        _tag: "unavailable",
        planDigest: plan.planDigest,
        message: APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE,
      })
      yield* Effect.fail(
        placeError({
          code: "policy_refused",
          message: APPLE_VM_SETUP_TEMPLATE_UNAVAILABLE_MESSAGE,
        }),
      )
    })
    const publishInstalls = (published: {
      readonly plan: VmSetupPlan
      readonly installs: ReadonlyArray<VmSetupHarnessInstall>
    }) =>
      input.publishHarnessInstalls === false
        ? Effect.void
        : writeVmSetupHarnessInstalls({
            execServer: input.execServer,
            processId: `harness-installs:${input.launchId}`,
            planDigest: published.plan.planDigest,
            installs: published.installs,
            deadlineEpochMs: input.deadlineEpochMs,
          })
    const runSetup = Effect.gen(function* () {
      if (plan === undefined || setup === undefined) return yield* Effect.void
      if (yield* Ref.get(setupDone)) return yield* Effect.void
      yield* requireExecScripts
      const snapshot = yield* input.onSnapshot
      if (
        plan.setupSections.length === 0 ||
        !input.coldBoot ||
        !input.fromTemplate ||
        Option.isSome(snapshot)
      ) {
        if (Option.isSome(snapshot) && plan.setupSections.length > 0) {
          yield* setup.report({
            _tag: "ready",
            planDigest: plan.planDigest,
            snapshotRef: snapshot.value.cacheRef,
            reused: true,
            builtAtEpochMs: snapshot.value.createdAtEpochMs,
            log: "",
            logTruncated: false,
          })
          yield* publishInstalls({
            plan,
            installs: snapshot.value.harnessInstalls,
          })
        }
        yield* Ref.set(setupDone, true)
        return yield* Effect.void
      }
      yield* setup.report({
        _tag: "building",
        planDigest: plan.planDigest,
        snapshotRef: null,
      })
      const built = yield* buildAppleVmSetupSnapshot({
        plan,
        execServer: input.execServer,
        setupEgress: setup.setupEgress,
        processIdPrefix: `setup:${input.launchId}`,
        deadlineEpochMs: input.deadlineEpochMs,
        installRuntime: input.installRuntime,
        capture: input.capture,
      }).pipe(
        Effect.tapError((error) =>
          setup.report({
            _tag: "aborted",
            planDigest: plan.planDigest,
            message: error.message,
          }),
        ),
      )
      if (built._tag !== "ready") {
        if (built._tag === "deadline") {
          yield* setup.report({
            _tag: "aborted",
            planDigest: plan.planDigest,
            message: appleVmSetupDeadlineMessage(built.section),
            ...built.log,
          })
          return yield* Effect.fail(deadline(built.section))
        }
        yield* setup.report({
          _tag: "failed",
          planDigest: plan.planDigest,
          section: built.section,
          ...built.log,
        })
        return yield* Effect.fail(
          failed("vm_setup_failed", built.section, built.log.log),
        )
      }
      if (Option.isNone(built.published))
        yield* setup.report({
          _tag: "aborted",
          planDigest: plan.planDigest,
          message:
            "VM setup finished but its snapshot was not saved; the next VM runs setup again.",
          ...built.log,
        })
      else
        yield* setup.report({
          _tag: "ready",
          planDigest: plan.planDigest,
          snapshotRef: built.published.value.cacheRef,
          reused: false,
          builtAtEpochMs: built.builtAtEpochMs,
          ...built.log,
        })
      yield* publishInstalls({
        plan,
        installs: built.harnessInstalls,
      })
      yield* Ref.set(setupDone, true)
      return yield* Effect.void
    })
    const runBoot = Effect.gen(function* () {
      if (
        plan === undefined ||
        setup === undefined ||
        plan.bootSections.length === 0 ||
        input.runBoot === false ||
        (yield* Ref.get(bootDone))
      )
        return
      if (input.startTaskEgress !== undefined) yield* input.startTaskEgress
      const booted = yield* runAppleVmBootSections({
        plan,
        execServer: input.execServer,
        environment: input.taskEgressEnvironment,
        processIdPrefix: `boot:${input.launchId}`,
        deadlineEpochMs: input.deadlineEpochMs,
      })
      if (booted.outcome._tag === "deadline")
        yield* Effect.fail(deadline(booted.outcome.section))
      if (booted.outcome._tag === "failed") {
        yield* setup.report({
          _tag: "boot_failed",
          planDigest: plan.planDigest,
          section: booted.outcome.section,
          ...booted.log,
        })
        yield* Effect.fail(
          failed("vm_boot_failed", booted.outcome.section, booted.log.log),
        )
      }
      yield* Ref.set(bootDone, true)
    })
    return runSetup.pipe(Effect.andThen(runBoot))
  })

export const appleVmSetupSnapshotKey = (input: {
  readonly plan: VmSetupPlan
  readonly ownerPrincipalRef: string
  readonly networkMode: AppleVirtualizationNetworkMode
}): AppleVirtualizationSetupSnapshotKey => ({
  ownerPrincipalRef: input.ownerPrincipalRef,
  assembledDigest: input.plan.assembledDigest,
  bootDigest: input.plan.bootDigest,
  networkMode: input.networkMode,
})

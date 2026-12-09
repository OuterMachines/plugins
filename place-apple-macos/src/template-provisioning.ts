import { APPLE_NETWORK_CARD_PROGRAM } from "@outermachines/visor/apple/network-card"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeAppleRuntimeDisks } from "@outer/plugin-place-apple-virtualization/shared/runtime-disk"
import {
  APPLE_MACOS_RUNTIME_PACK_ID,
  appleVirtualizationMacosIdentity,
} from "@outer/plugin-place-apple-virtualization/shared/driver"
import { APPLE_VIRTUALIZATION_EXEC_SERVER_PORT } from "@outermachines/visor/apple/guest-profiles"
import { APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT } from "@outermachines/visor/apple/protocol"
import { APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET } from "@outer/plugin-place-apple-virtualization/shared/guest-runtime-packs"
import type { AppleVirtualizationHelperObservationService } from "@outermachines/visor/apple/helper-observation"
import type { AppleDialInHost } from "@outer/plugin-place-apple-virtualization/shared/task-place"
import {
  APPLE_MACOS_RELEASE_REFRESHABLE_RANGE,
  APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
  APPLE_VIRTUALIZATION_MACOS_PLACE_CPUS,
  APPLE_VIRTUALIZATION_MACOS_PLACE_MEMORY_BYTES,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
} from "@outer/plugin-place-apple-virtualization/shared/runtime-pack"
import {
  APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME,
  type AppleVirtualizationTemplateService,
} from "@outermachines/visor/apple/template"
import type {
  PlaceLocalBuild,
  PlaceLocalBuildProgress,
} from "@outer/services/place"
import {
  RuntimeExecutableTargetArtifacts,
  runtimePackVersionSatisfies,
} from "@outer/services/runtime-executable"
import {
  Cause,
  Config,
  Effect,
  Option,
  Queue,
  Ref,
  Schema,
  Stream,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import type { ChildProcessSpawner } from "effect/process"
import {
  APPLE_MACOS_GUEST_TOOLS_FILE,
  appleMacosGuestToolsScript,
} from "#apple-macos/guest-tools"
import {
  APPLE_MACOS_TEMPLATE_DISK_BYTES,
  installAppleMacosLocalRelease,
  refreshAppleMacosLocalRelease,
  sealAppleMacosTemplate,
} from "#apple-macos/template-build"
import {
  APPLE_MACOS_BROKER_FILE,
  appleMacosToolsRequirement,
} from "#apple-macos/tools-pack"
import { appleMacosGuestRestoreImageBuild } from "@outermachines/visor/apple/macos-template/restore-image"
import { appleMacosTemplateGuestNamesArguments } from "@outermachines/visor/apple/macos-template/guest-names"
import { APPLE_MACOS_OUTER_GUEST_NAMES } from "@outer/plugin-place-apple-virtualization/shared/template-labels"
import * as Crypto from "@outer/utils/crypto"

const MAXIMUM_FRAME_BYTES = 1_048_576
const NEEDS_DISK_EXIT_CODE = 3
const GIGABYTE = 1_000_000_000
const PERCENT_STEP = 5
const STOPPED_BY_SIGNAL = -1
const BROKER_STATE_FOLDER = "native-host-brokers"
const PARKED_STATE_FOLDER = "native-host-parked"
const STANDING_STATE_FOLDER = "standing-vms"
const MACOS_BOOT_FOLDER = "macos-boot"
const RUNNING_VMS_FOLDER = "places"
const RUNNING_VM_POLL = "5 seconds"
const RUNNING_VM_POLLS = 720

class AppleMacosBuildFailure extends Error {}

const BuildEventSchema = Schema.Struct({
  event: Schema.String,
  step: Schema.optional(Schema.String),
  receivedBytes: Schema.optional(Schema.Number),
  expectedBytes: Schema.optional(Schema.Number),
  fraction: Schema.optional(Schema.Number),
  requiredBytes: Schema.optional(Schema.Number),
  availableBytes: Schema.optional(Schema.Number),
  build: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})

const decodeBuildEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(BuildEventSchema),
)

const decodeLocalProvision = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      managedTargets: Schema.Array(
        Schema.Struct({
          source: Schema.Struct({
            kind: Schema.Literal("local-directory"),
            path: Schema.NonEmptyString,
          }),
        }),
      ),
    }),
  ),
)

const decodeReleaseVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)

const PUBLISH_PACKS =
  "Publish this Outer's plugins and VM packs to its release server (bun run release:local:plugins on the computer that builds them)"

const SETTLE_STEP = "settle"

const STEP_MESSAGES = new Map<string, PlaceLocalBuildProgress>([
  [
    "find_image",
    { message: "Finding the newest macOS for this Mac", fraction: 0 },
  ],
  ["download", { message: "Downloading macOS", fraction: 0 }],
  ["verify", { message: "Checking the macOS download", fraction: 0.5 }],
  ["install", { message: "Installing macOS", fraction: 0.5 }],
  [
    "first_boot",
    { message: "Starting macOS for the first time", fraction: 0.7 },
  ],
  ["patch", { message: "Preparing macOS for Tasks", fraction: 0.85 }],
  [SETTLE_STEP, { message: "Checking the prepared macOS", fraction: 0.86 }],
  [
    "developer_tools",
    { message: "Installing Apple's Command Line Tools", fraction: 0.87 },
  ],
  [
    "base_tools",
    {
      message: "Installing Node, Bun, Homebrew and other tools",
      fraction: 0.89,
    },
  ],
])

const percentStep = (fraction: number) =>
  Math.floor((fraction * 100) / PERCENT_STEP) * PERCENT_STEP

const gigabytes = (bytes: number) => `${Math.ceil(bytes / GIGABYTE)} GB`

type LocalBuildServices =
  | AppleVirtualizationHelperObservationService
  | AppleVirtualizationTemplateService
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem
  | Path

type AppleMacosTemplateDialIn = Pick<
  AppleDialInHost,
  "mint" | "connected" | "end"
>

type BuilderInputLine =
  | {
      readonly dial: {
        readonly port: number
        readonly instanceId: string
        readonly credential: string
        readonly handoverSocketPath: string
        readonly notifySocketPath: string
      }
      readonly relaySocketPath: string
    }
  | {
      readonly fence: Effect.Success<
        ReturnType<AppleMacosTemplateDialIn["connected"]>
      >
    }
  | { readonly failed: string }

const inputLine = (line: BuilderInputLine) =>
  new TextEncoder().encode(`${JSON.stringify(line)}\n`)

export const makeAppleMacosLocalBuild = (
  dataRoot: string,
  dialIn: AppleMacosTemplateDialIn,
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<LocalBuildServices>()
    const fs = yield* FileSystem
    const path = yield* Path
    const artifacts = yield* Effect.serviceOption(
      RuntimeExecutableTargetArtifacts,
    )
    const home = (yield* Config.String("HOME").pipe(
      Config.withDefault(""),
    )).trim()
    if (Option.isNone(artifacts) || home === "")
      return Option.none<PlaceLocalBuild>()
    const supportRoot = path.join(
      home,
      "Library",
      "Application Support",
      "Outer",
    )
    const macosRoot = path.join(supportRoot, "virtualization", "macos")
    const buildRoot = path.join(macosRoot, "build")
    const releaseRoot = path.join(macosRoot, "release")
    const provisionPath = path.join(
      supportRoot,
      "runtime-packs",
      "provisions",
      `${APPLE_MACOS_RUNTIME_PACK_ID}.json`,
    )

    const runBuilder = (input: {
      readonly toolPath: string
      readonly attachedDiskPath: string
      readonly guestToolsPath: string
      readonly progress: (
        progress: PlaceLocalBuildProgress,
      ) => Effect.Effect<void>
    }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const environmentProjection =
            yield* makeRuntimeExecutableEnvironmentProjection({
              projectionClass: "confinement_provider_host",
              launchDeclaration: {},
            })
          const crypto = yield* Crypto.Crypto
          const builderInput = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          yield* Effect.addFinalizer(() => Queue.end(builderInput))
          const mintedDial = yield* Ref.make(Option.none<string>())
          const mintDialForSettle = Effect.gen(function* () {
            if (Option.isSome(yield* Ref.get(mintedDial))) return
            const nonce = yield* crypto.randomUUIDv4
            const dial = yield* dialIn
              .mint(`vm-template:macos:${nonce}`)
              .pipe(
                Effect.mapError(
                  (cause) => new AppleMacosBuildFailure(cause.message),
                ),
              )
            yield* Ref.set(mintedDial, Option.some(dial.instanceId))
            yield* Effect.addFinalizer(() =>
              dialIn.end(dial.instanceId, "its macOS image build ended"),
            )
            yield* Queue.offer(
              builderInput,
              inputLine({
                dial: {
                  port: APPLE_VIRTUALIZATION_EXEC_SERVER_DIAL_PORT,
                  instanceId: dial.instanceId,
                  credential: dial.credential,
                  handoverSocketPath: dial.handoverSocketPath,
                  notifySocketPath: dial.notifySocketPath,
                },
                relaySocketPath: dial.relaySocketPath,
              }),
            )
          })
          const answerGuest = Ref.get(mintedDial).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new AppleMacosBuildFailure(
                      "The macOS image's VM started before Outer gave it a way to reach it.",
                    ),
                  ),
                onSome: (instanceId) => dialIn.connected(instanceId),
              }),
            ),
            Effect.match({
              onFailure: (cause) => ({ failed: cause.message }),
              onSuccess: (fence) => ({ fence }),
            }),
            Effect.flatMap((answer) =>
              Queue.offer(builderInput, inputLine(answer)),
            ),
          )
          const child = yield* spawnProjectedCommand(
            makeProjectedCommand(
              input.toolPath,
              [
                "build",
                "--root",
                buildRoot,
                "--cpu",
                String(APPLE_VIRTUALIZATION_MACOS_PLACE_CPUS),
                "--memory-bytes",
                String(APPLE_VIRTUALIZATION_MACOS_PLACE_MEMORY_BYTES),
                "--disk-bytes",
                String(APPLE_MACOS_TEMPLATE_DISK_BYTES),
                "--attached-disk",
                input.attachedDiskPath,
                "--exec-port",
                String(APPLE_VIRTUALIZATION_EXEC_SERVER_PORT),
                "--max-frame-bytes",
                String(MAXIMUM_FRAME_BYTES),
                "--guest-tools-script",
                input.guestToolsPath,
                ...appleMacosTemplateGuestNamesArguments(
                  APPLE_MACOS_OUTER_GUEST_NAMES,
                ),
              ],
              {
                detached: false,
                stdin: Stream.fromQueue(builderInput),
                stdout: "pipe",
                stderr: "pipe",
                environmentProjection,
              },
            ),
          )
          const lastPercent = yield* Ref.make("")
          const failure = yield* Ref.make<string | undefined>(undefined)
          const needs = yield* Ref.make<
            | {
                readonly requiredBytes: number
                readonly availableBytes: number
              }
            | undefined
          >(undefined)
          const report = (key: string, update: PlaceLocalBuildProgress) =>
            Ref.modify(lastPercent, (current) => [current !== key, key]).pipe(
              Effect.flatMap((changed) =>
                changed ? input.progress(update) : Effect.void,
              ),
            )
          const handleLine = (line: string) =>
            Effect.gen(function* () {
              const decoded = decodeBuildEvent(line)
              if (Option.isNone(decoded)) return
              const event = decoded.value
              if (event.event === "guest_dialing")
                yield* Effect.forkScoped(answerGuest)
              else if (event.event === "step" && event.step !== undefined) {
                if (event.step === SETTLE_STEP) yield* mintDialForSettle
                const step = STEP_MESSAGES.get(event.step)
                if (step !== undefined) yield* report(event.step, step)
              } else if (
                event.event === "download" &&
                event.receivedBytes !== undefined &&
                event.expectedBytes !== undefined &&
                event.expectedBytes > 0
              ) {
                const share = event.receivedBytes / event.expectedBytes
                const percent = percentStep(share)
                yield* report(`download:${String(percent)}`, {
                  message: `Downloading macOS (${gigabytes(event.expectedBytes)}): ${String(percent)}%`,
                  fraction: (percent / 100) * 0.5,
                })
              } else if (
                event.event === "install_progress" &&
                event.fraction !== undefined
              ) {
                const percent = percentStep(event.fraction)
                yield* report(`install:${String(percent)}`, {
                  message: `Installing macOS: ${String(percent)}%`,
                  fraction: 0.5 + (percent / 100) * 0.2,
                })
              } else if (
                event.event === "needs_disk" &&
                event.requiredBytes !== undefined &&
                event.availableBytes !== undefined
              ) {
                yield* Ref.set(needs, {
                  requiredBytes: event.requiredBytes,
                  availableBytes: event.availableBytes,
                })
              } else if (
                event.event === "failed" &&
                event.message !== undefined
              )
                yield* Ref.set(failure, event.message)
            })
          yield* Effect.all(
            [
              child.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.runForEach(handleLine),
              ),
              Stream.runDrain(child.stderr),
            ],
            { concurrency: "unbounded", discard: true },
          )
          const exitCode = yield* child.exitCode.pipe(
            Effect.map(Number),
            Effect.orElseSucceed(() => STOPPED_BY_SIGNAL),
          )
          const short = yield* Ref.get(needs)
          if (exitCode === NEEDS_DISK_EXIT_CODE && short !== undefined)
            return {
              kind: "needs_setup" as const,
              message: `macOS needs ${gigabytes(short.requiredBytes)} free on this Mac to set up, and it has ${gigabytes(short.availableBytes)}. Free some space, then press Set up to try again.`,
            }
          if (exitCode !== 0)
            return yield* Effect.fail(
              new AppleMacosBuildFailure(
                (yield* Ref.get(failure)) ??
                  "The macOS build stopped before it finished. Try again to carry on from where it stopped.",
              ),
            )
          return { kind: "built" as const }
        }),
      )

    const heldReleaseVersions = fs.readFileString(provisionPath).pipe(
      Effect.flatMap(decodeLocalProvision),
      Effect.flatMap(({ managedTargets }) =>
        Effect.forEach(managedTargets, ({ source }) =>
          fs
            .readFileString(
              path.join(
                source.path,
                APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
              ),
            )
            .pipe(
              Effect.flatMap(decodeReleaseVersion),
              Effect.map((release) => release.version),
            ),
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )

    const localBuild: PlaceLocalBuild = {
      tools: appleMacosToolsRequirement,
      built: heldReleaseVersions.pipe(
        Effect.map(
          (versions) =>
            versions.length > 0 &&
            versions.every((version) =>
              runtimePackVersionSatisfies(
                version,
                APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
              ),
            ),
        ),
      ),
      toolsUnavailable: heldReleaseVersions.pipe(
        Effect.map((versions) => {
          const older = versions.find(
            (version) =>
              !runtimePackVersionSatisfies(
                version,
                APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
              ),
          )
          return older === undefined
            ? `This Outer needs ${appleMacosToolsRequirement.packId} ${appleMacosToolsRequirement.versionRange} to build its macOS image, and this computer's release server does not offer it. ${PUBLISH_PACKS}, then choose Set up.`
            : runtimePackVersionSatisfies(
                  older,
                  APPLE_MACOS_RELEASE_REFRESHABLE_RANGE,
                )
              ? `This Outer needs ${APPLE_MACOS_RUNTIME_PACK_ID} ${APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE}, and this computer holds ${older}, whose macOS image this Outer keeps and gives newer tools. ${PUBLISH_PACKS}, then choose Set up.`
              : `This Outer needs ${APPLE_MACOS_RUNTIME_PACK_ID} ${APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE}, and this computer holds ${older}, a macOS image an older Outer built. ${PUBLISH_PACKS}, then choose Set up to build the macOS image again.`
        }),
      ),
      remove: Effect.gen(function* () {
        const brokersRoot = path.join(dataRoot, BROKER_STATE_FOLDER)
        const named = yield* fs
          .readDirectory(brokersRoot)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const brokers = (yield* Effect.forEach(named, (name) =>
          fs.exists(path.join(brokersRoot, name, MACOS_BOOT_FOLDER)).pipe(
            Effect.orElseSucceed(() => false),
            Effect.map((holdsMacos) =>
              holdsMacos ? [path.join(brokersRoot, name)] : [],
            ),
          ),
        )).flat()
        const vmRunning = Effect.forEach(brokers, (broker) =>
          fs.readDirectory(path.join(broker, RUNNING_VMS_FOLDER)).pipe(
            Effect.map((running) => running.length > 0),
            Effect.orElseSucceed(() => false),
          ),
        ).pipe(Effect.map((running) => running.some(Boolean)))
        for (
          let waited = 0;
          waited < RUNNING_VM_POLLS && (yield* vmRunning);
          waited += 1
        )
          yield* Effect.sleep(RUNNING_VM_POLL)
        yield* Effect.forEach(
          [
            provisionPath,
            macosRoot,
            path.join(
              dataRoot,
              PARKED_STATE_FOLDER,
              appleVirtualizationMacosIdentity.parkedFolder,
            ),
            path.join(
              dataRoot,
              STANDING_STATE_FOLDER,
              appleVirtualizationMacosIdentity.parkedFolder,
            ),
            ...brokers,
          ],
          (target) => fs.remove(target, { recursive: true, force: true }),
          { discard: true },
        )
      }).pipe(
        Effect.provide(services),
        Effect.catch((cause) =>
          Effect.logWarning("The macOS VMs could not be removed.", { cause }),
        ),
      ),
      run: ({ toolPath, progress }) =>
        Effect.gen(function* () {
          const toolsRoot = path.dirname(toolPath)
          const tools = {
            helperPath: path.join(toolsRoot, APPLE_MACOS_BROKER_FILE),
            networkPath: path.join(toolsRoot, APPLE_NETWORK_CARD_PROGRAM),
            installerPath: path.join(
              toolsRoot,
              APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
            ),
          }
          if (
            yield* refreshAppleMacosLocalRelease({
              ...tools,
              releaseRoot,
              provisionPath,
            })
          )
            return { kind: "built" as const }
          const artifact = yield* artifacts.value.resolve(
            APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET,
          )
          yield* fs.makeDirectory(buildRoot, { recursive: true, mode: 0o700 })
          const attachedDisks = yield* makeAppleRuntimeDisks
          const attachedDisk = yield* attachedDisks.forHost({
            privateStateRoot: buildRoot,
            artifact,
            guest: "macos",
          })
          const guestToolsPath = path.join(
            buildRoot,
            APPLE_MACOS_GUEST_TOOLS_FILE,
          )
          yield* fs.writeFileString(guestToolsPath, appleMacosGuestToolsScript)
          const built = yield* runBuilder({
            toolPath,
            attachedDiskPath: attachedDisk.path,
            guestToolsPath,
            progress,
          })
          if (built.kind !== "built") return built
          yield* progress({ message: "Sealing the macOS image", fraction: 0.9 })
          yield* fs.remove(releaseRoot, { recursive: true, force: true })
          yield* fs.remove(
            path.join(
              buildRoot,
              APPLE_VIRTUALIZATION_TEMPLATE_MANIFEST_FILE_NAME,
            ),
            { force: true },
          )
          yield* sealAppleMacosTemplate({
            templateRoot: buildRoot,
            restoreImageBuild:
              yield* appleMacosGuestRestoreImageBuild(buildRoot),
          })
          yield* progress({
            message: "Putting the macOS image in place",
            fraction: 0.97,
          })
          yield* installAppleMacosLocalRelease({
            templateRoot: buildRoot,
            ...tools,
            releaseRoot,
            provisionPath,
          })
          yield* fs.remove(buildRoot, { recursive: true, force: true })
          return { kind: "built" as const }
        }).pipe(
          Effect.provide(services),
          Effect.tapError((cause) =>
            Effect.logWarning("The macOS image could not be built.", { cause }),
          ),
          Effect.mapError((cause) =>
            cause instanceof AppleMacosBuildFailure
              ? cause
              : new AppleMacosBuildFailure(
                  "The macOS image could not be built on this computer.",
                ),
          ),
        ),
    }
    return Option.some(localBuild)
  })

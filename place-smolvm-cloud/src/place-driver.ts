import { resolveSmolCloudBaseUrl } from "#smolvm-cloud/accounts"
import {
  makeSmolCloudClient,
  placeErrorFromSmolCloud,
  type SmolCloudClientConfig,
} from "#smolvm-cloud/api"
import {
  SMOLVM_CLOUD_ALLOW_HOSTS_ENV,
  SMOLVM_CLOUD_BASE_URL_ENV,
  SMOLVM_CLOUD_DEFAULT_IMAGE,
  SMOLVM_CLOUD_DEFAULT_RESOURCES,
  SMOLVM_CLOUD_FINGERPRINT,
  SMOLVM_CLOUD_GUEST_EXEC_PORT,
  SMOLVM_CLOUD_GUEST_EXEC_SERVER_PATH,
  SMOLVM_CLOUD_GUEST_EXEC_SERVER_RELATIVE,
  SMOLVM_CLOUD_IMAGE_ENV,
  SMOLVM_CLOUD_IMAGE_PULL_HOSTS,
  SMOLVM_CLOUD_PROFILE_ID,
  SMOLVM_CLOUD_PROVIDER_ID,
  hostArchitecture,
  smolMachineArch,
  unavailable,
} from "#smolvm-cloud/identity"
import {
  smolvmCloudCapabilityReport,
  smolvmCloudProfileAndProvider,
} from "#smolvm-cloud/report"
import {
  openMachineTunnel,
  type MachineTunnelHandle,
} from "#smolvm-cloud/tunnel"
import { EXEC_WORKSPACE_ROOT_BASE } from "@outer/exec-server"
import { VM_GUEST_RUNTIME_ROOT } from "@outer/gate/contracts/vm-setup"
import {
  PlaceDriver,
  PlaceDriverHost,
  PlaceError,
  environmentDigestOf,
  placeError,
  renderVmSetupSection,
  verifyVmSetupPlan,
  vmSetupDigestOf,
  type PlaceDriverExecTarget,
  type PlaceDriverPreparation,
  type PlaceDriverPrepared,
  type VmSetupPlan,
} from "@outer/services/place"
import { canonicalJson } from "@outer/utils/canonical-json"
import * as Crypto from "@outer/utils/crypto"
import { requireExecResponseEpoch } from "@outermachines/visor/agent/fence"
import {
  EXEC_COMMAND_PROTOCOL_VERSION,
  type ExecFenceMetadata,
} from "@outermachines/visor/agent/protocol"
import {
  quiesceExecScripts,
  runExecScript,
} from "@outermachines/visor/agent/script"
import {
  EXEC_SERVER_FRAME_BYTES,
  attachExecServerProcess,
  dialExecServerSocket,
  exchangeExecServer,
} from "@outermachines/visor/agent/socket-client"
import {
  Clock,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  type Types,
} from "effect"
import * as Hex from "effect/encoding/Hex"

const MISSING_ACCOUNT_MESSAGE =
  "Add your Smol Machines API key in Settings -> Plugins to use Smol Machines Cloud VMs."
const TASK_PLACE_KIND = "outer.smolvm-cloud-task-place.v1"
const DRIVER_LABEL_KEY = "outer.driver"
const ROLE_LABEL_KEY = "outer.role"
const SETUP_HEX_LABEL_KEY = "outer.setup-hex"
const SETUP_COMMITTED_LABEL_KEY = "outer.setup-committed"
const COMPUTER_HASH_LABEL_KEY = "outer.computer-hash"
const PLACE_ID_LABEL_KEY = "outer.place-id"
const MACHINE_BOOT_TIMEOUT_MS = 120_000
const BOOT_SECTION_TIMEOUT_MS = 120_000
const BOOT_SECTION_MARGIN_MS = 10_000

const TaskRecoveryHandleSchema = Schema.Struct({
  kind: Schema.Literal(TASK_PLACE_KIND),
  placeId: Schema.String,
  generation: Schema.Number,
  taskId: Schema.String,
  identity: Schema.String,
  machineId: Schema.String,
})

const refused = (message: string, cause?: unknown) =>
  Effect.fail(placeError({ code: "policy_refused", message, cause }))

const verifiedPlan = (plan: VmSetupPlan) =>
  verifyVmSetupPlan(plan).pipe(
    Effect.mapError((cause) =>
      placeError({
        code: "policy_refused",
        message: `vm_setup_unavailable: ${cause.message}`,
        cause,
      }),
    ),
  )

type VerifiedVmSetupPlan = Effect.Success<ReturnType<typeof verifiedPlan>>

type BootEntry =
  | {
      readonly kind: "setup"
      readonly request: PlaceDriverPreparation
      readonly buildId: string
      readonly key: string
      readonly setupHex: string
      readonly machineId: string
      readonly imageRef: string
      readonly arch: "arm64" | "amd64"
      readonly tunnel: MachineTunnelHandle
      readonly fence: ExecFenceMetadata
      readonly target: PlaceDriverExecTarget
      readonly plan: VerifiedVmSetupPlan
    }
  | {
      readonly kind: "open"
      readonly request: PlaceDriverPreparation
      readonly machineId: string
      readonly arch: "arm64" | "amd64"
      readonly tunnel: MachineTunnelHandle
      readonly fence: ExecFenceMetadata
      readonly target: PlaceDriverExecTarget
      readonly environmentDigest: PlaceDriverPrepared["environmentDigest"]
      readonly restored: boolean
    }

type SetupBuild = {
  readonly buildId: string
  readonly key: string
  readonly setupHex: string
  readonly machineId: string
  readonly imageRef: string
  readonly arch: "arm64" | "amd64"
  readonly tunnel: MachineTunnelHandle
  readonly fence: ExecFenceMetadata
  readonly target: PlaceDriverExecTarget
}

type SetupSnapshotEntry = {
  readonly key: string
  readonly setupHex: string
  readonly machineId: string
  readonly createdAtEpochMs: number
}

type ActivePlace = {
  readonly placeId: string
  readonly generation: number
  readonly taskId: string
  readonly identity: string
  readonly machineId: string
  readonly arch: "arm64" | "amd64"
  readonly tunnel: MachineTunnelHandle
  readonly fence: ExecFenceMetadata
  readonly execServerSha256: string
  readonly disposableJob: string | undefined
}

type SuspendedPlace = {
  readonly placeId: string
  readonly generation: number
  readonly taskId: string
  readonly identity: string
  readonly machineId: string
  readonly arch: "arm64" | "amd64"
  readonly fence: ExecFenceMetadata
  readonly execServerSha256: string
  readonly environmentDigest: PlaceDriverPrepared["environmentDigest"]
}

const stripShaPrefix = (value: string) => value.replace(/^sha256:/u, "")

const readEnvTrimmed = (name: string): string | undefined => {
  const value = process.env[name]?.trim()
  return value === undefined || value === "" ? undefined : value
}

const resolveImageReference = () =>
  readEnvTrimmed(SMOLVM_CLOUD_IMAGE_ENV) ?? SMOLVM_CLOUD_DEFAULT_IMAGE

const resolvePullAllowedHosts = (): ReadonlyArray<string> => {
  const configured = readEnvTrimmed(SMOLVM_CLOUD_ALLOW_HOSTS_ENV)
  if (configured === undefined) return SMOLVM_CLOUD_IMAGE_PULL_HOSTS
  const parsed = configured
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
  return parsed.length > 0 ? parsed : SMOLVM_CLOUD_IMAGE_PULL_HOSTS
}

const sanitizeLabelValue = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9._/-]/gu, "-").slice(0, 128) || "unknown"

function resolveMachineResources(
  preparation: PlaceDriverPreparation["preparation"],
) {
  const size = preparation.placeSize
  const cpus = Math.max(
    1,
    size?.cpuCount ?? SMOLVM_CLOUD_DEFAULT_RESOURCES.cpus,
  )
  const memoryMb = Math.max(
    512,
    Math.round(
      (size?.memoryBytes ??
        SMOLVM_CLOUD_DEFAULT_RESOURCES.memoryMb * 1_048_576) / 1_048_576,
    ),
  )
  const diskGb = Math.max(
    4,
    Math.ceil(
      (preparation.placeDiskBytes ??
        SMOLVM_CLOUD_DEFAULT_RESOURCES.diskGb * 1_073_741_824) / 1_073_741_824,
    ),
  )
  return { cpus, memoryMb, diskGb }
}

const targetOf = (input: {
  readonly socketPath: string
  readonly fence: ExecFenceMetadata
}): PlaceDriverExecTarget => ({
  endpoint: { path: input.socketPath, link: "local" },
  fence: input.fence,
  workspaceBase: EXEC_WORKSPACE_ROOT_BASE,
  maxFrameBytes: EXEC_SERVER_FRAME_BYTES,
  guestPlatform: "linux",
})

const suspendedKeyOf = (taskId: string, identity: string) =>
  `${taskId}\0${identity}`

const exchangeExecJson = (
  socketPath: string,
  request: Parameters<typeof exchangeExecServer>[1],
) =>
  exchangeExecServer(socketPath, request).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(Schema.Json)(raw).pipe(
        Effect.mapError((cause) =>
          unavailable("Exec server returned unreadable JSON.", cause),
        ),
      ),
    ),
    Effect.mapError((cause) =>
      cause instanceof PlaceError
        ? cause
        : unavailable("Exec server exchange failed.", cause),
    ),
  )

const makeSmolvmCloudDriver = Effect.gen(function* () {
  const host = yield* PlaceDriverHost
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const crypto = yield* Crypto.Crypto
  const opening = host.opening
  const tunnelSocketDir = path.join(opening.privateStateRoot, "tunnels")

  const randomHex = (byteCount: number) =>
    crypto.randomBytes(byteCount).pipe(
      Effect.map((bytes) => Hex.encode(bytes)),
      Effect.mapError((cause) =>
        unavailable("Could not generate random token.", cause),
      ),
    )

  const digestJsonHex = (value: Schema.Json) =>
    crypto
      .digest("SHA-256", new TextEncoder().encode(canonicalJson(value)))
      .pipe(
        Effect.map((bytes) => Hex.encode(bytes)),
        Effect.mapError((cause) =>
          unavailable("Could not compute SHA-256 digest.", cause),
        ),
      )

  const computerHash = yield* digestJsonHex(opening.computerId).pipe(
    Effect.map((hex) => hex.slice(0, 24)),
  )

  const readConfig = Effect.gen(function* () {
    const secretOption = yield* host.accountSecret
    if (Option.isNone(secretOption)) return Option.none<SmolCloudClientConfig>()
    const apiKey = secretOption.value.trim()
    if (apiKey === "") return Option.none<SmolCloudClientConfig>()
    const settingsOption = yield* host.accountSettings
    const settings = Option.getOrUndefined(settingsOption)
    const baseUrl = resolveSmolCloudBaseUrl({
      settings,
      envBaseUrl: readEnvTrimmed(SMOLVM_CLOUD_BASE_URL_ENV),
    })
    return Option.some({ baseUrl, apiKey })
  })

  const requireConfig = readConfig.pipe(
    Effect.flatMap((config) =>
      Option.isSome(config)
        ? Effect.succeed(config.value)
        : Effect.fail(unavailable(MISSING_ACCOUNT_MESSAGE)),
    ),
  )

  const requireClient = requireConfig.pipe(Effect.map(makeSmolCloudClient))

  const boots = new Map<string, BootEntry>()
  const builds = new Map<string, SetupBuild>()
  const snapshots = new Map<string, SetupSnapshotEntry>()
  const activePlaces = new Map<string, ActivePlace>()
  const suspendedByTask = new Map<string, SuspendedPlace>()
  const stoppingMode = yield* Ref.make<"silent" | "quit" | null>(null)
  const snapshotGate = yield* Semaphore.make(1)
  const stopsSilently = Ref.get(stoppingMode).pipe(
    Effect.map((mode) => mode === "silent"),
  )

  const makeFence = (leaseId: string, epoch = 1) =>
    Effect.gen(function* () {
      const tokenBytes = yield* crypto.randomBytes(32)
      const digest = yield* crypto.digest("SHA-256", tokenBytes)
      const fence: ExecFenceMetadata = {
        protocol: "visor.fence.v1",
        leaseId,
        epoch,
        tokenHash: `sha256:${Hex.encode(digest)}`,
      }
      return fence
    }).pipe(
      Effect.mapError((cause) =>
        unavailable("Could not mint exec fence credentials.", cause),
      ),
    )

  const handshakeExecServer = (input: {
    readonly action: "admit" | "wake"
    readonly socketPath: string
    readonly fence: ExecFenceMetadata
    readonly expectedExecServerSha256: string
    readonly commandId: string
  }) =>
    Effect.gen(function* () {
      const hostTimeUnixMs = yield* Clock.currentTimeMillis
      const command = {
        protocol: EXEC_COMMAND_PROTOCOL_VERSION,
        commandId: input.commandId,
        action: input.action,
        leaseId: input.fence.leaseId,
        epoch: input.fence.epoch,
        hostTimeUnixMs,
      }
      const answer = yield* exchangeExecServer(input.socketPath, command, [
        input.fence,
      ]).pipe(
        Effect.retry({ schedule: Schedule.spaced("150 millis"), times: 60 }),
        Effect.mapError((cause) =>
          unavailable(
            `Smol Machines guest exec server did not accept ${input.action}: ${cause.message}`,
            cause,
          ),
        ),
      )
      const response = yield* requireExecResponseEpoch(
        input.fence,
        answer,
      ).pipe(
        Effect.mapError((cause) =>
          unavailable(
            `Smol Machines guest exec server rejected fence: ${cause.message}`,
            cause,
          ),
        ),
      )
      if (
        response.commandId !== input.commandId ||
        response.execServerDigest !== input.expectedExecServerSha256
      ) {
        return yield* Effect.fail(
          unavailable(
            "Smol Machines guest exec server did not confirm its expected binary digest.",
          ),
        )
      }
      return response
    })

  const closeActivePlace = (place: ActivePlace, deleteRemote: boolean) =>
    Effect.gen(function* () {
      activePlaces.delete(place.placeId)
      yield* place.tunnel.close
      if (!deleteRemote) return
      const client = yield* requireClient.pipe(Effect.option)
      if (Option.isSome(client)) {
        yield* client.value.deleteMachine(place.machineId).pipe(Effect.ignore)
      }
    })

  const closeBootEntry = (bootId: string, deleteRemote: boolean) =>
    Effect.gen(function* () {
      const entry = boots.get(bootId)
      if (entry === undefined) return
      boots.delete(bootId)
      yield* entry.tunnel.close
      if (!deleteRemote) return
      if (entry.kind === "setup") builds.delete(entry.key)
      const client = yield* requireClient.pipe(Effect.option)
      if (Option.isSome(client)) {
        yield* client.value.deleteMachine(entry.machineId).pipe(Effect.ignore)
      }
    })

  const closeSetupBuild = (build: SetupBuild, deleteRemote: boolean) =>
    Effect.gen(function* () {
      yield* build.tunnel.close
      if (!deleteRemote) return
      const client = yield* requireClient.pipe(Effect.option)
      if (Option.isSome(client)) {
        yield* client.value.deleteMachine(build.machineId).pipe(Effect.ignore)
      }
    })

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const silent = (yield* Ref.get(stoppingMode)) === "silent"
      for (const bootId of Array.from(boots.keys())) {
        yield* closeBootEntry(bootId, !silent).pipe(Effect.ignore)
      }
      for (const [key, build] of builds) {
        builds.delete(key)
        yield* closeSetupBuild(build, true).pipe(Effect.ignore)
      }
      for (const place of Array.from(activePlaces.values())) {
        yield* closeActivePlace(place, !silent).pipe(Effect.ignore)
      }
      if (!silent) {
        const client = yield* requireClient.pipe(Effect.option)
        for (const [key, suspended] of suspendedByTask) {
          suspendedByTask.delete(key)
          if (Option.isSome(client)) {
            yield* client.value
              .deleteMachine(suspended.machineId)
              .pipe(Effect.ignore)
          }
        }
      }
    }),
  )

  const checkDeclaredProfile = (input: {
    readonly binding: PlaceDriverPreparation["binding"]
    readonly preparation: PlaceDriverPreparation["preparation"]
  }) =>
    Effect.gen(function* () {
      const expected = yield* smolvmCloudProfileAndProvider({
        computerId: opening.computerId,
        architecture: hostArchitecture(),
      }).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.mapError((cause) =>
          unavailable(
            "Could not compute expected Smol Machines Cloud profile.",
            cause,
          ),
        ),
      )
      if (
        input.binding.provider.providerId !== SMOLVM_CLOUD_PROVIDER_ID ||
        input.binding.profileId !== SMOLVM_CLOUD_PROFILE_ID ||
        input.binding.validatorFingerprint !== SMOLVM_CLOUD_FINGERPRINT ||
        input.preparation.provider.providerId !== SMOLVM_CLOUD_PROVIDER_ID ||
        expected.provider.providerId !== input.preparation.provider.providerId
      ) {
        yield* refused(
          "This Task place request does not name Smol Machines Cloud.",
        )
      }
    })

  const setupSnapshotKeyOf = (input: {
    readonly ownerPrincipalRef: string
    readonly plan: VmSetupPlan
    readonly architecture: "arm64" | "x64"
  }) =>
    Effect.gen(function* () {
      const verified = yield* verifiedPlan(input.plan).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
      )
      const imageRef = resolveImageReference()
      const arch = smolMachineArch(input.architecture)
      const keyHex = yield* digestJsonHex({
        schemaVersion: "outer.smolvm-cloud-setup-snapshot-key.v1",
        ownerPrincipalRef: input.ownerPrincipalRef,
        assembledDigest: verified.assembledDigest,
        bootDigest: verified.bootDigest,
        imageRef,
        arch,
      })
      return {
        plan: verified,
        key: `sha256:${keyHex}`,
        setupHex: keyHex,
        imageRef,
        arch,
      }
    })

  const findSnapshot = (keyOrRef: string) =>
    snapshotGate.withPermits(1)(
      Effect.gen(function* () {
        const client = yield* requireClient
        const cached = snapshots.get(keyOrRef)
        const hex = stripShaPrefix(keyOrRef)
        if (cached !== undefined) {
          const check = yield* client
            .getMachine(cached.machineId)
            .pipe(Effect.result)
          if (
            check._tag === "Success" &&
            (check.success.state === "started" ||
              check.success.state === "paused")
          ) {
            return {
              snapshotRef: cached.key,
              machineId: cached.machineId,
              createdAtEpochMs: cached.createdAtEpochMs,
            }
          }
          snapshots.delete(keyOrRef)
        }
        const listed = yield* client
          .listMachines({
            labels: {
              [DRIVER_LABEL_KEY]: SMOLVM_CLOUD_PROVIDER_ID,
              [ROLE_LABEL_KEY]: "setup",
              [SETUP_HEX_LABEL_KEY]: hex,
              [SETUP_COMMITTED_LABEL_KEY]: "true",
            },
          })
          .pipe(
            Effect.mapError((error) =>
              placeErrorFromSmolCloud(
                "Could not query Smol Machines setup snapshots",
                error,
              ),
            ),
          )
        const reusable = listed
          .filter(
            (machine) =>
              machine.state === "started" || machine.state === "paused",
          )
          .sort(
            (left, right) =>
              Date.parse(right.createdAt) - Date.parse(left.createdAt),
          )[0]
        if (reusable === undefined) return null
        const createdAtEpochMs = Date.parse(reusable.createdAt) || Date.now()
        const snapshotKey = `sha256:${hex}`
        snapshots.set(snapshotKey, {
          key: snapshotKey,
          setupHex: hex,
          machineId: reusable.id,
          createdAtEpochMs,
        })
        return {
          snapshotRef: snapshotKey,
          machineId: reusable.id,
          createdAtEpochMs,
        }
      }),
    )

  const seedExecServerAndRuntime = (input: {
    readonly client: ReturnType<typeof makeSmolCloudClient>
    readonly machineId: string
    readonly artifact: PlaceDriverPreparation["artifact"]
  }) =>
    Effect.gen(function* () {
      const execServerBytes = yield* fs
        .readFile(input.artifact.execServer.executablePath)
        .pipe(
          Effect.mapError((cause) =>
            unavailable(
              `Could not read exec server binary ${input.artifact.execServer.executablePath}: ${cause.message}`,
              cause,
            ),
          ),
        )
      const runtimeBytes = yield* fs
        .readFile(input.artifact.executablePath)
        .pipe(
          Effect.mapError((cause) =>
            unavailable(
              `Could not read guest runtime binary ${input.artifact.executablePath}: ${cause.message}`,
              cause,
            ),
          ),
        )
      const runtimeHex = stripShaPrefix(input.artifact.manifest.identity.sha256)
      const runtimeRelativePath = `${VM_GUEST_RUNTIME_ROOT.replace(/^\/+/u, "")}/${runtimeHex}`
      yield* input.client
        .putFile(
          input.machineId,
          SMOLVM_CLOUD_GUEST_EXEC_SERVER_RELATIVE,
          new Uint8Array(execServerBytes),
          { mode: "755", uid: 0, gid: 0 },
        )
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Could not upload outer-exec-server to Smol Machines VM",
              error,
            ),
          ),
        )
      yield* input.client
        .putFile(
          input.machineId,
          runtimeRelativePath,
          new Uint8Array(runtimeBytes),
          { mode: "555", uid: 0, gid: 0 },
        )
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Could not upload Outer runtime to Smol Machines VM",
              error,
            ),
          ),
        )
    })

  const startGuestExecServerAndDial = (input: {
    readonly client: ReturnType<typeof makeSmolCloudClient>
    readonly machineId: string
    readonly execServerSha256: string
    readonly leaseId: string
    readonly epoch?: number
    readonly action?: "admit" | "wake"
  }) =>
    Effect.gen(function* () {
      yield* input.client
        .execCommand(
          input.machineId,
          {
            command: [
              SMOLVM_CLOUD_GUEST_EXEC_SERVER_PATH,
              "--listen-tcp",
              `0.0.0.0:${String(SMOLVM_CLOUD_GUEST_EXEC_PORT)}`,
              "--runtime-root",
              VM_GUEST_RUNTIME_ROOT,
            ],
            background: true,
          },
          { retryWhileBooting: true },
        )
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Could not start outer-exec-server inside Smol Machines VM",
              error,
            ),
          ),
        )
      yield* input.client
        .waitUntilReady(input.machineId, MACHINE_BOOT_TIMEOUT_MS, {
          requirePortReady: true,
        })
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Smol Machines VM exec port did not become ready",
              error,
            ),
          ),
        )
      const tunnel = yield* openMachineTunnel({
        machineId: input.machineId,
        port: SMOLVM_CLOUD_GUEST_EXEC_PORT,
        socketDir: tunnelSocketDir,
        getConfig: requireConfig,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(Crypto.Crypto, crypto),
      )
      const fence = yield* makeFence(input.leaseId, input.epoch ?? 1)
      yield* handshakeExecServer({
        action: input.action ?? "admit",
        socketPath: tunnel.socketPath,
        fence,
        expectedExecServerSha256: input.execServerSha256,
        commandId: `${input.action ?? "admit"}:${input.leaseId}:${String(fence.epoch)}`,
      }).pipe(Effect.onError(() => tunnel.close))
      return {
        tunnel,
        fence,
        target: targetOf({ socketPath: tunnel.socketPath, fence }),
      }
    })

  const createAndBootBaseMachine = (input: {
    readonly client: ReturnType<typeof makeSmolCloudClient>
    readonly role: "setup" | "task"
    readonly imageRef: string
    readonly arch: "arm64" | "amd64"
    readonly resources: {
      readonly cpus: number
      readonly memoryMb: number
      readonly diskGb: number
    }
    readonly artifact: PlaceDriverPreparation["artifact"]
    readonly labels: Readonly<Record<string, string>>
    readonly leaseId: string
    readonly branchable: boolean
  }) =>
    Effect.gen(function* () {
      const suffix = yield* randomHex(6)
      const machine = yield* input.client
        .createMachine({
          name: `outer-${input.role}-${suffix}`,
          source: {
            type: "image",
            reference: input.imageRef,
            arch: input.arch,
          },
          resources: input.resources,
          ports: [{ port: SMOLVM_CLOUD_GUEST_EXEC_PORT }],
          network: {
            mode: "allowCidrs",
            hosts: resolvePullAllowedHosts(),
            cidrs: [],
          },
          branchable: input.branchable,
          public: false,
          command: ["/bin/sh", "-c", "while :; do sleep 3600; done"],
          labels: input.labels,
          start: true,
          waitReady: false,
          autoStopSeconds: 0,
        })
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud("Could not create Smol Machines VM", error),
          ),
        )
      return yield* Effect.gen(function* () {
        yield* input.client
          .waitUntilReady(machine.id, MACHINE_BOOT_TIMEOUT_MS, {
            requirePortReady: false,
          })
          .pipe(
            Effect.mapError((error) =>
              placeErrorFromSmolCloud(
                "Smol Machines VM did not reach started state",
                error,
              ),
            ),
          )
        yield* seedExecServerAndRuntime({
          client: input.client,
          machineId: machine.id,
          artifact: input.artifact,
        })
        yield* input.client
          .updateNetwork(machine.id, {
            mode: "allowCidrs",
            cidrs: ["127.0.0.1/32"],
            hosts: [],
          })
          .pipe(
            Effect.mapError((error) =>
              placeErrorFromSmolCloud(
                "Could not enforce egress lockdown on Smol Machines VM",
                error,
              ),
            ),
          )
        const dialed = yield* startGuestExecServerAndDial({
          client: input.client,
          machineId: machine.id,
          execServerSha256: input.artifact.execServer.sha256,
          leaseId: input.leaseId,
        })
        return {
          machine,
          ...dialed,
        }
      }).pipe(
        Effect.onError(() =>
          input.client.deleteMachine(machine.id).pipe(Effect.ignore),
        ),
      )
    })

  const quiesceAndStopSetupAgent = (input: {
    readonly client: ReturnType<typeof makeSmolCloudClient>
    readonly build: SetupBuild
  }) =>
    Effect.gen(function* () {
      yield* quiesceExecScripts({
        fence: {
          leaseId: input.build.fence.leaseId,
          epoch: input.build.fence.epoch,
        },
        commandId: `quiesce:${input.build.buildId}`,
        graceMs: 1_000,
        exchange: (request) =>
          exchangeExecJson(input.build.tunnel.socketPath, request),
      }).pipe(Effect.ignore)
      yield* input.build.tunnel.close
      yield* input.client
        .execCommand(input.build.machineId, {
          command: [
            "/bin/sh",
            "-c",
            "pkill -x outer-exec-server >/dev/null 2>&1 || true; rm -rf /run/outer/tcp-*",
          ],
        })
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Could not quiesce Smol Machines setup VM",
              error,
            ),
          ),
        )
    })

  const commitBuild = (build: SetupBuild, key: string) =>
    Effect.gen(function* () {
      const client = yield* requireClient
      yield* quiesceAndStopSetupAgent({ client, build })
      const updated = yield* client
        .updateLabels(build.machineId, {
          [SETUP_COMMITTED_LABEL_KEY]: "true",
        })
        .pipe(
          Effect.mapError((error) =>
            placeErrorFromSmolCloud(
              "Could not mark Smol Machines setup snapshot committed",
              error,
            ),
          ),
        )
      const createdAtEpochMs =
        Date.parse(updated.createdAt) || (yield* Clock.currentTimeMillis)
      snapshots.set(key, {
        key,
        setupHex: build.setupHex,
        machineId: build.machineId,
        createdAtEpochMs,
      })
      return {
        snapshotRef: key,
        machineId: build.machineId,
        createdAtEpochMs,
      }
    }).pipe(Effect.onError(() => closeSetupBuild(build, true)))

  const beginSetupBuild = (input: {
    readonly key: string
    readonly setupHex: string
    readonly imageRef: string
    readonly arch: "arm64" | "amd64"
    readonly artifact: PlaceDriverPreparation["artifact"]
    readonly resources: {
      readonly cpus: number
      readonly memoryMb: number
      readonly diskGb: number
    }
    readonly ownerPrincipalRef: string
  }) =>
    Effect.gen(function* () {
      const client = yield* requireClient
      const prior = builds.get(input.key)
      if (prior !== undefined) {
        builds.delete(input.key)
        yield* closeSetupBuild(prior, true).pipe(Effect.ignore)
      }
      const buildId = yield* randomHex(12)
      const opened = yield* createAndBootBaseMachine({
        client,
        role: "setup",
        imageRef: input.imageRef,
        arch: input.arch,
        resources: input.resources,
        artifact: input.artifact,
        branchable: true,
        leaseId: `setup-${buildId}`,
        labels: {
          [DRIVER_LABEL_KEY]: SMOLVM_CLOUD_PROVIDER_ID,
          [ROLE_LABEL_KEY]: "setup",
          [COMPUTER_HASH_LABEL_KEY]: computerHash,
          [SETUP_HEX_LABEL_KEY]: input.setupHex,
          [SETUP_COMMITTED_LABEL_KEY]: "false",
          "outer.owner": sanitizeLabelValue(input.ownerPrincipalRef),
        },
      })
      const build: SetupBuild = {
        buildId,
        key: input.key,
        setupHex: input.setupHex,
        machineId: opened.machine.id,
        imageRef: input.imageRef,
        arch: input.arch,
        tunnel: opened.tunnel,
        fence: opened.fence,
        target: opened.target,
      }
      builds.set(input.key, build)
      return build
    })

  const runBootSections = (input: {
    readonly plan: VerifiedVmSetupPlan
    readonly placeId: string
    readonly socketPath: string
    readonly fence: ExecFenceMetadata
    readonly deadlineEpochMs: number
  }) =>
    Effect.forEach(
      input.plan.bootSections,
      (section, index) =>
        Effect.gen(function* () {
          const remaining =
            input.deadlineEpochMs -
            BOOT_SECTION_MARGIN_MS -
            (yield* Clock.currentTimeMillis)
          const outcome = yield* runExecScript({
            fence: { leaseId: input.fence.leaseId, epoch: input.fence.epoch },
            processId: `boot:task-place:${input.placeId}:${String(index)}`,
            script: renderVmSetupSection(section),
            timeoutMs: Math.max(
              1,
              Math.min(BOOT_SECTION_TIMEOUT_MS, remaining),
            ),
            exchange: (request) => exchangeExecJson(input.socketPath, request),
            attach: (request) =>
              attachExecServerProcess(
                dialExecServerSocket(input.socketPath),
                request,
                { stopsSilently },
              ),
            onOutput: () => Effect.void,
          }).pipe(
            Effect.mapError((cause) =>
              placeError({
                code: "policy_refused",
                message: `Smol Machines boot section did not complete: ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
            ),
          )
          if (outcome.timedOut || outcome.exitCode !== 0) {
            yield* refused(
              `A boot section in Smol Machines VM ${outcome.timedOut ? "timed out" : `exited with ${String(outcome.exitCode)}`}.`,
            )
          }
        }),
      { discard: true },
    )

  const openTaskMachine = (input: {
    readonly request: PlaceDriverPreparation
    readonly setupMachineId: string | null
    readonly plan: VerifiedVmSetupPlan | undefined
    readonly imageRef: string
    readonly arch: "arm64" | "amd64"
  }): Effect.Effect<
    Extract<BootEntry, { readonly kind: "open" }>,
    PlaceError
  > =>
    Effect.gen(function* () {
      const client = yield* requireClient
      const resources = resolveMachineResources(input.request.preparation)
      const leaseId = input.request.place.placeId
      const labels = {
        [DRIVER_LABEL_KEY]: SMOLVM_CLOUD_PROVIDER_ID,
        [ROLE_LABEL_KEY]: "task",
        [COMPUTER_HASH_LABEL_KEY]: computerHash,
        [PLACE_ID_LABEL_KEY]: sanitizeLabelValue(input.request.place.placeId),
      }
      const opened =
        input.setupMachineId !== null
          ? yield* Effect.gen(function* () {
              const sourceId = input.setupMachineId!
              const sourceInfo = yield* client
                .getMachine(sourceId)
                .pipe(
                  Effect.mapError((error) =>
                    placeErrorFromSmolCloud(
                      "Could not read Smol Machines setup base",
                      error,
                    ),
                  ),
                )
              if (sourceInfo.state === "stopped") {
                yield* client.startMachine(sourceInfo.id, false).pipe(
                  Effect.andThen(
                    client.waitUntilReady(
                      sourceInfo.id,
                      MACHINE_BOOT_TIMEOUT_MS,
                      { requirePortReady: false },
                    ),
                  ),
                  Effect.mapError((error) =>
                    placeErrorFromSmolCloud(
                      "Could not start Smol Machines setup base before branching",
                      error,
                    ),
                  ),
                )
              }
              const suffix = yield* randomHex(6)
              const branch = yield* client
                .branchMachine(sourceId, {
                  name: `outer-task-${suffix}`,
                  branchable: false,
                  freezeSource: true,
                  labels,
                  ports: [{ port: SMOLVM_CLOUD_GUEST_EXEC_PORT }],
                })
                .pipe(
                  Effect.mapError((error) =>
                    placeErrorFromSmolCloud(
                      "Could not create CoW branch from Smol Machines setup base",
                      error,
                    ),
                  ),
                )
              return yield* Effect.gen(function* () {
                yield* client
                  .waitUntilReady(branch.id, MACHINE_BOOT_TIMEOUT_MS, {
                    requirePortReady: false,
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      placeErrorFromSmolCloud(
                        "Smol Machines CoW branch did not start",
                        error,
                      ),
                    ),
                  )
                const dialed = yield* startGuestExecServerAndDial({
                  client,
                  machineId: branch.id,
                  execServerSha256: input.request.artifact.execServer.sha256,
                  leaseId,
                })
                return {
                  machine: branch,
                  ...dialed,
                }
              }).pipe(
                Effect.onError(() =>
                  client.deleteMachine(branch.id).pipe(Effect.ignore),
                ),
              )
            })
          : yield* createAndBootBaseMachine({
              client,
              role: "task",
              imageRef: input.imageRef,
              arch: input.arch,
              resources,
              artifact: input.request.artifact,
              branchable: false,
              leaseId,
              labels,
            })

      if (input.plan !== undefined && input.plan.bootSections.length > 0) {
        yield* runBootSections({
          plan: input.plan,
          placeId: input.request.place.placeId,
          socketPath: opened.tunnel.socketPath,
          fence: opened.fence,
          deadlineEpochMs: input.request.preparation.expiresAtEpochMs,
        }).pipe(
          Effect.onError(() =>
            opened.tunnel.close.pipe(
              Effect.andThen(
                client.deleteMachine(opened.machine.id).pipe(Effect.ignore),
              ),
            ),
          ),
        )
      }

      const environmentDigest = yield* environmentDigestOf({
        providerId: SMOLVM_CLOUD_PROVIDER_ID,
        machineId: opened.machine.id,
        arch: input.arch,
        runtimeSha256: input.request.artifact.manifest.identity.sha256,
        setupDigest:
          input.plan === undefined ? null : yield* vmSetupDigestOf(input.plan),
      })

      return {
        kind: "open",
        request: input.request,
        machineId: opened.machine.id,
        arch: input.arch,
        tunnel: opened.tunnel,
        fence: opened.fence,
        target: opened.target,
        environmentDigest,
        restored: false,
      }
    })

  const resumeSuspended = (input: {
    readonly request: PlaceDriverPreparation
  }): Effect.Effect<
    Option.Option<Extract<BootEntry, { readonly kind: "open" }>>,
    PlaceError
  > =>
    Effect.gen(function* () {
      const key = suspendedKeyOf(
        input.request.preparation.taskId,
        input.request.preparation.identity,
      )
      const suspended = suspendedByTask.get(key)
      if (suspended === undefined) return Option.none()
      suspendedByTask.delete(key)
      const client = yield* requireClient
      const resumed = yield* Effect.gen(function* () {
        yield* client
          .resumeMachine(suspended.machineId)
          .pipe(
            Effect.mapError((error) =>
              placeErrorFromSmolCloud(
                "Could not resume suspended Smol Machines VM",
                error,
              ),
            ),
          )
        yield* client
          .waitUntilReady(suspended.machineId, MACHINE_BOOT_TIMEOUT_MS, {
            requirePortReady: true,
          })
          .pipe(
            Effect.mapError((error) =>
              placeErrorFromSmolCloud(
                "Resumed Smol Machines VM did not become ready",
                error,
              ),
            ),
          )
        const tunnel = yield* openMachineTunnel({
          machineId: suspended.machineId,
          port: SMOLVM_CLOUD_GUEST_EXEC_PORT,
          socketDir: tunnelSocketDir,
          getConfig: requireConfig,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(Crypto.Crypto, crypto),
        )
        const nextEpoch = suspended.fence.epoch + 1
        const nextFence = yield* makeFence(suspended.fence.leaseId, nextEpoch)
        yield* handshakeExecServer({
          action: "wake",
          socketPath: tunnel.socketPath,
          fence: nextFence,
          expectedExecServerSha256: input.request.artifact.execServer.sha256,
          commandId: `wake:${suspended.fence.leaseId}:${String(nextEpoch)}`,
        }).pipe(Effect.onError(() => tunnel.close))
        return {
          kind: "open" as const,
          request: input.request,
          machineId: suspended.machineId,
          arch: suspended.arch,
          tunnel,
          fence: nextFence,
          target: targetOf({ socketPath: tunnel.socketPath, fence: nextFence }),
          environmentDigest: suspended.environmentDigest,
          restored: true,
        }
      }).pipe(Effect.result)

      if (resumed._tag === "Failure") {
        yield* client.deleteMachine(suspended.machineId).pipe(Effect.ignore)
        return Option.none()
      }
      return Option.some(resumed.success)
    })

  const preparedFromBoot = (
    boot: Extract<BootEntry, { readonly kind: "open" }>,
  ): PlaceDriverPrepared => {
    const entry: ActivePlace = {
      placeId: boot.request.place.placeId,
      generation: boot.request.place.generation,
      taskId: boot.request.preparation.taskId,
      identity: boot.request.preparation.identity,
      machineId: boot.machineId,
      arch: boot.arch,
      tunnel: boot.tunnel,
      fence: boot.fence,
      execServerSha256: boot.request.artifact.execServer.sha256,
      disposableJob: boot.request.preparation.disposableJob?.reservationId,
    }
    activePlaces.set(entry.placeId, entry)
    const prepared: Types.Mutable<PlaceDriverPrepared> = {
      recoveryHandle: {
        kind: TASK_PLACE_KIND,
        placeId: entry.placeId,
        generation: entry.generation,
        taskId: entry.taskId,
        identity: entry.identity,
        machineId: entry.machineId,
      },
      value: {
        providerId: SMOLVM_CLOUD_PROVIDER_ID,
        placeId: entry.placeId,
        generation: entry.generation,
        machineId: entry.machineId,
      },
      environmentDigest: boot.environmentDigest,
      placeStart: { restored: boot.restored },
      processId: `task-place:${entry.placeId}:g${String(entry.generation)}`,
      target: boot.target,
    }
    if (entry.disposableJob !== undefined) {
      prepared.disposableJob = entry.disposableJob
    }
    return prepared
  }

  const decodeRecoveryHandle = (raw: Schema.Json) =>
    Schema.decodeUnknownEffect(TaskRecoveryHandleSchema)(raw).pipe(
      Effect.mapError((cause) =>
        placeError({
          code: "policy_refused",
          message:
            "This Smol Machines recovery handle is unrecognized or malformed.",
          cause,
        }),
      ),
    )

  return PlaceDriver.of({
    inspect: () =>
      smolvmCloudCapabilityReport({
        computerId: opening.computerId,
        architecture: hostArchitecture(),
      }).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.mapError((cause) =>
          unavailable(
            "Could not build Smol Machines capability report.",
            cause,
          ),
        ),
        Effect.flatMap((report) =>
          Schema.decodeUnknownEffect(Schema.Json)(report).pipe(
            Effect.mapError((cause) =>
              unavailable(
                "Could not encode Smol Machines capability report.",
                cause,
              ),
            ),
          ),
        ),
      ),

    "provisioner.ready": () =>
      readConfig.pipe(
        Effect.map((config) =>
          Option.isNone(config)
            ? { ready: false as const, reason: MISSING_ACCOUNT_MESSAGE }
            : { ready: true as const },
        ),
      ),

    capacity: ({ preparation }) =>
      requireClient.pipe(
        Effect.flatMap((client) => client.getAccount()),
        Effect.map((account) => {
          const requestedMemory =
            preparation.placeSize?.memoryBytes ??
            SMOLVM_CLOUD_DEFAULT_RESOURCES.memoryMb * 1_048_576
          return {
            limit: Math.max(1, account.effectiveMaxMemoryMb) * 1_048_576,
            units: Math.max(512 * 1_048_576, requestedMemory),
            active: Math.max(1, account.effectiveMaxConcurrentMachines),
          }
        }),
        Effect.mapError((error) =>
          placeErrorFromSmolCloud(
            "Could not read Smol Machines account capacity",
            error,
          ),
        ),
      ),

    "vmSetup.key": (input) =>
      setupSnapshotKeyOf({
        ownerPrincipalRef: input.ownerPrincipalRef,
        plan: input.plan,
        architecture: hostArchitecture(),
      }).pipe(Effect.map(({ key }) => ({ key }))),

    "vmSetup.begin": (input) =>
      Effect.gen(function* () {
        const computed = yield* setupSnapshotKeyOf({
          ownerPrincipalRef: input.ownerPrincipalRef,
          plan: input.plan,
          architecture: input.artifact.manifest.identity.architecture,
        })
        if (computed.key !== input.key) {
          return yield* refused(
            "This VM setup build's key does not match the plan digest computed for Smol Machines Cloud.",
          )
        }
        const existing = yield* findSnapshot(computed.key)
        if (existing !== null) {
          return {
            kind: "ready" as const,
            snapshot: {
              snapshotRef: existing.snapshotRef,
              createdAtEpochMs: existing.createdAtEpochMs,
            },
          }
        }
        const build = yield* beginSetupBuild({
          key: computed.key,
          setupHex: computed.setupHex,
          imageRef: computed.imageRef,
          arch: computed.arch,
          artifact: input.artifact,
          resources: SMOLVM_CLOUD_DEFAULT_RESOURCES,
          ownerPrincipalRef: input.ownerPrincipalRef,
        })
        const deadlineEpochMs = (yield* Clock.currentTimeMillis) + 7_200_000
        return {
          kind: "build" as const,
          target: build.target,
          deadlineEpochMs,
        }
      }),

    "vmSetup.commit": ({ key }) =>
      Effect.gen(function* () {
        const build = builds.get(key)
        if (build === undefined) {
          return yield* refused(
            "No active Smol Machines VM setup build holds this key.",
          )
        }
        builds.delete(key)
        const committed = yield* commitBuild(build, key)
        return {
          snapshotRef: committed.snapshotRef,
          createdAtEpochMs: committed.createdAtEpochMs,
        }
      }),

    "vmSetup.abort": ({ key }) =>
      Effect.gen(function* () {
        const build = builds.get(key)
        builds.delete(key)
        if (build !== undefined) {
          yield* closeSetupBuild(build, true).pipe(Effect.ignore)
        }
        return null
      }),

    "vmSetup.snapshot": ({ snapshotRef }) =>
      findSnapshot(snapshotRef).pipe(
        Effect.map((found) =>
          found === null
            ? null
            : {
                snapshotRef: found.snapshotRef,
                createdAtEpochMs: found.createdAtEpochMs,
              },
        ),
      ),

    "vmSetup.attachedSpaces": () => Effect.succeed(null),

    "prepare.boot": (input) =>
      Effect.gen(function* () {
        yield* checkDeclaredProfile(input)
        const bootId = yield* randomHex(16)
        if (!input.preparation.disposableJob) {
          const resumed = yield* resumeSuspended({ request: input })
          if (Option.isSome(resumed)) {
            boots.set(bootId, resumed.value)
            return {
              bootId,
              setup: "ready" as const,
              target: resumed.value.target,
            }
          }
        }
        const arch = smolMachineArch(
          input.artifact.manifest.identity.architecture,
        )
        const imageRef = resolveImageReference()
        const setup = input.setup
        if (setup !== undefined) {
          const computed = yield* setupSnapshotKeyOf({
            ownerPrincipalRef: setup.ownerPrincipalRef,
            plan: setup.plan,
            architecture: input.artifact.manifest.identity.architecture,
          })
          if (computed.plan.setupSections.length > 0) {
            const existing = yield* findSnapshot(computed.key)
            if (existing === null) {
              const build = yield* beginSetupBuild({
                key: computed.key,
                setupHex: computed.setupHex,
                imageRef: computed.imageRef,
                arch: computed.arch,
                artifact: input.artifact,
                resources: resolveMachineResources(input.preparation),
                ownerPrincipalRef: setup.ownerPrincipalRef,
              })
              boots.set(bootId, {
                kind: "setup",
                request: input,
                buildId: build.buildId,
                key: computed.key,
                setupHex: computed.setupHex,
                machineId: build.machineId,
                imageRef: build.imageRef,
                arch: build.arch,
                tunnel: build.tunnel,
                fence: build.fence,
                target: build.target,
                plan: computed.plan,
              })
              return {
                bootId,
                setup: "needed" as const,
                target: build.target,
              }
            }
            const opened = yield* openTaskMachine({
              request: input,
              setupMachineId: existing.machineId,
              plan: computed.plan,
              imageRef: computed.imageRef,
              arch: computed.arch,
            })
            boots.set(bootId, opened)
            return {
              bootId,
              setup: "ready" as const,
              target: opened.target,
            }
          }
          const opened = yield* openTaskMachine({
            request: input,
            setupMachineId: null,
            plan: computed.plan,
            imageRef: computed.imageRef,
            arch: computed.arch,
          })
          boots.set(bootId, opened)
          return {
            bootId,
            setup: "ready" as const,
            target: opened.target,
          }
        }
        const opened = yield* openTaskMachine({
          request: input,
          setupMachineId: null,
          plan: undefined,
          imageRef,
          arch,
        })
        boots.set(bootId, opened)
        return {
          bootId,
          setup: "ready" as const,
          target: opened.target,
        }
      }),

    "prepare.setupDone": ({ bootId }) =>
      Effect.gen(function* () {
        const boot = boots.get(bootId)
        if (boot === undefined || boot.kind !== "setup") {
          return yield* refused(
            "This Smol Machines VM boot is not waiting for its setup.",
          )
        }
        builds.delete(boot.key)
        const committed = yield* commitBuild(
          {
            buildId: boot.buildId,
            key: boot.key,
            setupHex: boot.setupHex,
            machineId: boot.machineId,
            imageRef: boot.imageRef,
            arch: boot.arch,
            tunnel: boot.tunnel,
            fence: boot.fence,
            target: boot.target,
          },
          boot.key,
        ).pipe(Effect.onError(() => Effect.sync(() => boots.delete(bootId))))
        const opened = yield* openTaskMachine({
          request: boot.request,
          setupMachineId: committed.machineId,
          plan: boot.plan,
          imageRef: boot.imageRef,
          arch: boot.arch,
        }).pipe(Effect.onError(() => Effect.sync(() => boots.delete(bootId))))
        boots.set(bootId, opened)
        return null
      }),

    "prepare.take": ({ bootId }) =>
      Effect.gen(function* () {
        const boot = boots.get(bootId)
        if (boot === undefined || boot.kind !== "open") {
          return yield* refused("This Smol Machines VM boot is not ready.")
        }
        boots.delete(bootId)
        return preparedFromBoot(boot)
      }),

    "prepare.abort": ({ bootId }) =>
      closeBootEntry(bootId, true).pipe(Effect.as(null)),

    close: ({ recoveryHandle, handOff, keepForChildren }) =>
      Effect.gen(function* () {
        const handle = yield* decodeRecoveryHandle(recoveryHandle)
        const active = activePlaces.get(handle.placeId)
        if (handOff === true || keepForChildren === true) {
          if (active !== undefined) {
            yield* closeActivePlace(active, false)
          }
          return null
        }
        if (active !== undefined) {
          yield* closeActivePlace(active, true)
        } else {
          const client = yield* requireClient.pipe(Effect.option)
          if (Option.isSome(client)) {
            yield* client.value
              .deleteMachine(handle.machineId)
              .pipe(Effect.ignore)
          }
        }
        return null
      }),

    release: ({ preparation, recoveryHandle, returnsToTask }) =>
      Effect.gen(function* () {
        const handle = yield* decodeRecoveryHandle(recoveryHandle)
        if (
          handle.taskId !== preparation.taskId ||
          handle.identity !== preparation.identity
        ) {
          return yield* refused(
            "The Smol Machines Task place's recovery changed its Task owner.",
          )
        }
        const active = activePlaces.get(handle.placeId)
        if (returnsToTask === true && !preparation.disposableJob) {
          const client = yield* requireClient.pipe(Effect.option)
          if (active !== undefined && Option.isSome(client)) {
            yield* quiesceExecScripts({
              fence: {
                leaseId: active.fence.leaseId,
                epoch: active.fence.epoch,
              },
              commandId: `quiesce:${active.placeId}`,
              graceMs: 1_000,
              exchange: (request) =>
                exchangeExecJson(active.tunnel.socketPath, request),
            }).pipe(Effect.ignore)
            const paused = yield* client.value
              .pauseMachine(active.machineId)
              .pipe(Effect.result)
            if (paused._tag === "Success") {
              activePlaces.delete(active.placeId)
              yield* active.tunnel.close
              const digest = yield* environmentDigestOf({
                providerId: SMOLVM_CLOUD_PROVIDER_ID,
                machineId: active.machineId,
                arch: active.arch,
                runtimeSha256: null,
                setupDigest: null,
              })
              suspendedByTask.set(
                suspendedKeyOf(handle.taskId, handle.identity),
                {
                  placeId: active.placeId,
                  generation: active.generation,
                  taskId: active.taskId,
                  identity: active.identity,
                  machineId: active.machineId,
                  arch: active.arch,
                  fence: active.fence,
                  execServerSha256: active.execServerSha256,
                  environmentDigest: digest,
                },
              )
              return { kept: true as const }
            }
          }
        }
        if (active !== undefined) {
          yield* closeActivePlace(active, true)
        } else {
          const client = yield* requireClient.pipe(Effect.option)
          if (Option.isSome(client)) {
            yield* client.value
              .deleteMachine(handle.machineId)
              .pipe(Effect.ignore)
          }
        }
        return null
      }),

    stopping: ({ how }) => Ref.set(stoppingMode, how).pipe(Effect.as(null)),

    share: ({ recoveryHandle, taskId }) =>
      Effect.gen(function* () {
        const handle = yield* decodeRecoveryHandle(recoveryHandle)
        const active = activePlaces.get(handle.placeId)
        if (active === undefined || active.disposableJob !== undefined) {
          return yield* refused(
            "Only a running Smol Machines Cloud Task VM can be shared.",
          )
        }
        return { shareId: taskId }
      }),

    unshare: () => Effect.succeed(null),

    sample: ({ recoveryHandle }) =>
      Effect.gen(function* () {
        const handle = yield* decodeRecoveryHandle(recoveryHandle)
        const client = yield* requireClient.pipe(Effect.option)
        if (Option.isNone(client)) return null
        const metrics = yield* client.value
          .getMetrics(handle.machineId)
          .pipe(Effect.option)
        if (Option.isNone(metrics)) return null
        const at =
          Date.parse(metrics.value.at) || (yield* Clock.currentTimeMillis)
        return {
          processId: null,
          rssBytes: (metrics.value.rssMb ?? 0) * 1_048_576,
          cpuTimeMs: metrics.value.cpuMillis ?? 0,
          processCount: null,
          openFileCount: null,
          sampledAt: new Date(at).toISOString(),
        }
      }),

    endpoint: ({ of }) =>
      Effect.sync(() => {
        if (of.kind === "prepared") {
          const decoded = Schema.decodeUnknownOption(TaskRecoveryHandleSchema)(
            of.recoveryHandle,
          )
          if (Option.isNone(decoded)) return { kind: "gone" as const }
          const active = activePlaces.get(decoded.value.placeId)
          return active === undefined
            ? { kind: "gone" as const }
            : {
                kind: "endpoint" as const,
                endpoint: {
                  path: active.tunnel.socketPath,
                  link: "local" as const,
                },
              }
        }
        if (of.kind === "boot") {
          const boot = boots.get(of.bootId)
          return boot === undefined
            ? { kind: "gone" as const }
            : {
                kind: "endpoint" as const,
                endpoint: {
                  path: boot.tunnel.socketPath,
                  link: "local" as const,
                },
              }
        }
        if (of.kind === "build") {
          const build = builds.get(of.key)
          return build === undefined
            ? { kind: "gone" as const }
            : {
                kind: "endpoint" as const,
                endpoint: {
                  path: build.tunnel.socketPath,
                  link: "local" as const,
                },
              }
        }
        return { kind: "gone" as const }
      }),
  })
})

export const smolvmCloudPlaceDriver = Layer.effect(
  PlaceDriver,
  makeSmolvmCloudDriver,
)

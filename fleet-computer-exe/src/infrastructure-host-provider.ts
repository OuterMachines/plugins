import {
  EXE_SANDBOX_VM_TAG,
  exeSandboxComputerTagSource,
} from "#fleet-computer-exe/ids"
import {
  type ComputerNetworkAnswer,
  ComputerNetworkAnswerSchema,
  INFRASTRUCTURE_HOST_GATEWAY_TARGET_LABEL,
  INFRASTRUCTURE_HOST_COMPUTER_LABEL,
  INFRASTRUCTURE_HOST_STOCK_IMAGE,
  type InfrastructureHostConnection,
  type InfrastructureHostExecKey,
  InfrastructureHostProvider,
  type InfrastructureHostGatewayTarget,
  type InfrastructureHostNetworkRead,
  type InfrastructureHostNetworkSetup,
  type InfrastructureHostProviderApi,
  type InfrastructureHostProviderCapabilities,
  InfrastructureHostProviderError,
  type InfrastructureHostCapacity,
  InfrastructureHostRecord,
  InfrastructureHostSpec,
  type InfrastructureHostId,
  InfrastructureHostOpReceipt,
  WEBHOOK_RECEIVER_PORT,
} from "@outer/fleet-computer-provider"
import { makeWithDefaults } from "@outer/effect-drizzle-sqlite"
import {
  compileCurrentSchema,
  installOrValidateCurrentSchema,
} from "@outer/effect-drizzle-sqlite/current-schema"
import { BunSqliteClient } from "@outer/effect-sqlite-bun"
import {
  Clock,
  Config,
  Context,
  Data,
  Effect,
  Equal,
  Exit,
  FileSystem,
  Hash,
  Layer,
  Option,
  Path,
  RcMap,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcessSpawner } from "effect/process"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { eq } from "drizzle-orm"
import {
  exeHosts,
  exeHostReceipts,
  exeHostSchema,
} from "#fleet-computer-exe/schema"
import { canonicalJson } from "@outer/utils/canonical-json"
import {
  EXE_API_ORIGIN,
  type ExeApi,
  type ExeApiError,
  type ExeVm,
  exeArgument as argument,
  exeAsRoot,
  makeExeApi,
} from "#fleet-computer-exe/exe-api"
import {
  type ExeFrontDoor,
  exeSshLastWords,
  openExeSshAgent,
  runOnExeVm,
} from "#fleet-computer-exe/exe-ssh"
import { WEBHOOKS_RECEIVER_VERSION } from "@outer/gate/http"
import { exeRegionLabel, isExeRegion } from "#fleet-computer-exe/regions"
import {
  exeStockBootstrapScript,
  exeStockStartCommand,
} from "#fleet-computer-exe/stock-host"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"
import * as NodeCrypto from "@outer/utils/node-crypto"
import * as BunServices from "@outer/utils/bun-services"

export const exeGatewayReadyCheck = "outer-gateway-ready"
const ReadyAnswerSchema = Schema.Struct({ ready: Schema.Literal(true) })
const LabelsSchema = Schema.Record(Schema.String, Schema.String)
const refuse = (
  code: InfrastructureHostProviderError["code"],
  message: string,
) => new InfrastructureHostProviderError({ code, message })
const notConnected = () =>
  refuse(
    "infrastructure_host_provider_not_connected",
    "exe.dev is not connected, so Outer cannot reach your hosted computers there.",
  )
const capabilitiesOf = (
  regions: ReadonlyArray<string>,
): InfrastructureHostProviderCapabilities => ({
  scaleToZero: false,
  archiveRestore: false,
  nestedVirtualization: false,
  attachedVolumes: false,
  publicIngress: true,
  regions: [...regions],
})
const EXE_STOCK_GATEWAY_TARGET = "bun-linux-x64"
const EXE_SIZE_FLAGS = {
  default: [],
  s: ["--cpu=2", "--memory=4GB"],
  m: ["--cpu=4", "--memory=8GB"],
  l: ["--cpu=8", "--memory=16GB"],
} satisfies Readonly<
  Record<InfrastructureHostSpec["size"], ReadonlyArray<string>>
>
const EXE_PLAN_DEFAULT_CAPACITY: InfrastructureHostCapacity = {
  cpuMillis: 2_000,
  memoryBytes: 4 * 1024 * 1024 * 1024,
  persistentBytes: 25 * 1024 * 1024 * 1024,
}
const capacityOfVm = (vm: ExeVm): InfrastructureHostCapacity | undefined =>
  vm.allocated_cpus !== undefined &&
  vm.memory_capacity_bytes !== undefined &&
  vm.disk_capacity_bytes !== undefined &&
  vm.allocated_cpus > 0 &&
  vm.memory_capacity_bytes > 0 &&
  vm.disk_capacity_bytes > 0
    ? {
        cpuMillis: Math.round(vm.allocated_cpus * 1000),
        memoryBytes: Math.round(vm.memory_capacity_bytes),
        persistentBytes: Math.round(vm.disk_capacity_bytes),
      }
    : undefined
const EXE_PART_BYTES = 2 * 1024 * 1024
type ExePartsHeld = {
  index: number
  pending: Array<Uint8Array>
  size: number
}
const joinBytes = (chunks: ReadonlyArray<Uint8Array>, size: number) => {
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}
const EXE_HOST_RECORDS_FILE = "exe-hosts.sqlite"
const ExeAccountSchema = Schema.Struct({ region: Schema.String })
const SETTING_NAME = /^[A-Z][A-Z0-9_]*$/u
const NETWORK_OPTION_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u
export const EXE_NETWORK_COMMAND = "outer-gateway-network"
export const exeNetworkCommand = (optionId: string) =>
  exeAsRoot([EXE_NETWORK_COMMAND, argument(optionId)].join(" "))
export const exeNetworkInput = (input: {
  readonly wrapKey: Redacted.Redacted | undefined
  readonly credential: Redacted.Redacted | undefined
}) =>
  new TextEncoder().encode(
    `${input.wrapKey === undefined ? "" : Redacted.value(input.wrapKey)}\n${input.credential === undefined ? "" : Redacted.value(input.credential)}\n`,
  )
const networkPending = (said: string) =>
  refuse(
    "infrastructure_host_network_pending",
    `The hosted computer is still joining its network; retry the same operation shortly. ${said}`,
  )
const networkFailed = (message: string) =>
  refuse("infrastructure_host_provider_failed", message)
class ExeSshUnanswered extends Data.TaggedError("ExeSshUnanswered")<{
  readonly said: string | null
}> {}
const unansweredMessage = (unanswered: ExeSshUnanswered) =>
  unanswered.said === null
    ? "The hosted computer does not answer over exe.dev's SSH front door yet."
    : `The hosted computer does not answer over exe.dev's SSH front door yet: ssh said ${unanswered.said}`
class ExeAgentKey implements Equal.Equal {
  constructor(readonly execKey: InfrastructureHostExecKey) {}

  [Hash.symbol]() {
    return Hash.string(this.execKey.publicKey)
  }

  [Equal.symbol](other: Equal.Equal): boolean {
    return (
      other instanceof ExeAgentKey &&
      other.execKey.publicKey === this.execKey.publicKey
    )
  }
}
const SHARED_AGENT_IDLE = "2 minutes"
const JOIN_RETRY = Schedule.min([
  Schedule.exponential("2 seconds", 1.5),
  Schedule.spaced("20 seconds"),
]).pipe(Schedule.upTo({ duration: "3 minutes" }))
const lastLine = (output: string) =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1) ?? ""
const unsupported = () =>
  Effect.fail(
    refuse(
      "infrastructure_host_operation_unsupported",
      "exe.dev has no host stop, archive, or reimage operation; a person's hosted computer stays on.",
    ),
  )
const GATEWAY_ENVIRONMENT_FILE = "/etc/outer/gateway.env"
export const exeGatewaySettings = (
  environment: Readonly<Record<string, string>>,
) =>
  Object.entries(environment)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}=${argument(value)}`)
export const exeGatewaySetupScript = (
  environment: Readonly<Record<string, string>>,
) =>
  [
    "#!/bin/sh",
    "set -eu",
    "umask 022",
    "install -d -m 0755 /etc/outer",
    `cat > ${GATEWAY_ENVIRONMENT_FILE}.partial <<'OUTER_GATEWAY_ENVIRONMENT'`,
    ...exeGatewaySettings(environment),
    "OUTER_GATEWAY_ENVIRONMENT",
    `mv ${GATEWAY_ENVIRONMENT_FILE}.partial ${GATEWAY_ENVIRONMENT_FILE}`,
    "",
  ].join("\n")

const GATEWAY_INSTALL_ROOT = "/opt/outer"
const SSH_CONNECTION_LOST = 255
const GATEWAY_CONFIGURATION = "/etc/outer"
const GATEWAY_STORE = "/var/lib/outer/gateway.sqlite"
export const exeGatewayUpdateCommand = (
  step: "begin" | "part" | "assemble" | "fetch" | "receive" | "install",
  ...values: ReadonlyArray<string>
) =>
  exeAsRoot(
    ["outer-gateway-update", step, GATEWAY_INSTALL_ROOT, ...values]
      .map(argument)
      .join(" "),
  )
export const exeGatewayTargetName = (target: InfrastructureHostGatewayTarget) =>
  `${target.target}-${target.releaseVersion}-${target.executableSha256.slice("sha256:".length, "sha256:".length + 12)}`
export const exeGatewayUpdateSteps = (input: {
  readonly target: InfrastructureHostGatewayTarget
  readonly probationSeconds: number
}) => {
  const name = exeGatewayTargetName(input.target)
  const digest = (sha256: string) => sha256.slice("sha256:".length)
  return {
    begin: exeGatewayUpdateCommand("begin", name),
    receive: exeGatewayUpdateCommand("receive", name),
    frames: input.target.files.map((file) => ({
      file,
      header: `${digest(file.sha256)} ${file.mode.toString(8).padStart(3, "0")} ${String(file.bytes)} ${file.path}\n`,
    })),
    install: exeGatewayUpdateCommand(
      "install",
      GATEWAY_CONFIGURATION,
      GATEWAY_STORE,
      name,
      String(input.probationSeconds),
    ),
    roster: input.target.files
      .map((file) => `${digest(file.sha256)}  ${file.path}\n`)
      .join(""),
    fetch:
      input.target.archive === undefined
        ? undefined
        : {
            command: exeGatewayUpdateCommand(
              "fetch",
              name,
              input.target.archive.url,
              digest(input.target.archive.sha256),
            ),
            wanted: input.target.files
              .map(
                (file) =>
                  `${file.mode.toString(8).padStart(3, "0")} ${file.path}\n`,
              )
              .join(""),
          },
  }
}
const updateStepRefused = (step: string, exitCode: number) =>
  exitCode === 65
    ? refuse(
        "infrastructure_host_update_refused",
        "The hosted computer refused the update because its files do not match the digests this computer named; it runs its Gateway as before.",
      )
    : exitCode === 75
      ? refuse(
          "infrastructure_host_update_refused",
          "Another update of the hosted computer is still in progress.",
        )
      : exitCode === 127
        ? refuse(
            "infrastructure_host_update_refused",
            "The hosted computer's image cannot update in place; make it again from a newer image.",
          )
        : refuse(
            "infrastructure_host_provider_failed",
            `The hosted computer's update step ${step} exited with ${String(exitCode)}.`,
          )

export const infrastructureHostSecret = (value: string) => Redacted.make(value)

export type ExeHostAccess = {
  readonly ssh: string
  readonly knownHostsRoot: string
  readonly token: Effect.Effect<
    Redacted.Redacted,
    InfrastructureHostProviderError
  >
}

const makeExeInfrastructureHostProvider = (access: ExeHostAccess) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const crypto = yield* Crypto.Crypto
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const db = yield* makeWithDefaults()
    const gate = yield* Semaphore.make(1)
    const frontDoor = (execKey: InfrastructureHostExecKey): ExeFrontDoor => ({
      ssh: access.ssh,
      knownHosts: (vmName) => path.join(access.knownHostsRoot, vmName),
      key: Effect.succeed(execKey),
    })
    const agents = yield* RcMap.make({
      lookup: (key: ExeAgentKey) =>
        openExeSshAgent(frontDoor(key.execKey)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        ),
      idleTimeToLive: SHARED_AGENT_IDLE,
    })
    const bundle = yield* compileCurrentSchema({
      schemaId: "exe-infrastructure-hosts",
      generation: 1,
      modules: [exeHostSchema],
    })
    yield* installOrValidateCurrentSchema(db, bundle)
    const hash = (text: string) =>
      crypto
        .digest("SHA-256", new TextEncoder().encode(text))
        .pipe(Effect.map(Hex.encode))
    const now = Clock.currentTimeMillis.pipe(
      Effect.map((at) => new Date(at).toISOString()),
    )
    const withApi = <A>(use: (api: ExeApi) => Effect.Effect<A, ExeApiError>) =>
      access.token.pipe(
        Effect.flatMap((token) =>
          makeExeApi(token, EXE_API_ORIGIN).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          ),
        ),
        Effect.flatMap(use),
        Effect.catchTag("ExeApiRefused", (refused) =>
          Effect.fail(
            refuse(
              "infrastructure_host_provider_failed",
              refused.reason === null
                ? `exe.dev refused the host operation (HTTP ${refused.status}).`
                : `exe.dev refused the host operation (HTTP ${refused.status}): ${refused.reason}${/[.!?]$/u.test(refused.reason) ? "" : "."}`,
            ),
          ),
        ),
      )
    const execute = <A, I>(command: string, schema: Schema.Codec<A, I>) =>
      withApi((api) => api.json(command, schema))
    const perform = (command: string) =>
      execute(command, Schema.Unknown).pipe(Effect.asVoid)
    const addAccessKey = (publicKey: string) =>
      perform(`ssh-key add ${argument(publicKey)}`).pipe(
        Effect.catch((cause) =>
          /already associated/iu.test(cause.message)
            ? Effect.void
            : Effect.logWarning(
                `exe.dev did not take this computer's key for the hosted computer (${cause.message}); add it to the exe.dev account once: ${publicKey}`,
              ),
        ),
      )
    const configuredRegion = Effect.gen(function* () {
      return yield* Config.String("OUTER_EXE_REGION").pipe(Config.option)
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
    const accountRegion = Effect.gen(function* () {
      const configured = yield* configuredRegion
      if (Option.isSome(configured)) return configured.value
      const account = yield* execute("whoami --json", ExeAccountSchema)
      return account.region !== ""
        ? account.region
        : ((yield* census())[0]?.region ?? null)
    })
    const moveAccount = (from: string, to: string) =>
      Effect.gen(function* () {
        if (Option.isSome(yield* configuredRegion) || !isExeRegion(to))
          return yield* refuse(
            "infrastructure_host_operation_unsupported",
            `exe.dev makes this account's VMs in ${exeRegionLabel(from)}, and Outer cannot move it to ${to}.`,
          )
        yield* perform(`set-region ${argument(to)}`).pipe(
          Effect.catchTag("InfrastructureHostProviderError", (refused) =>
            refuse(
              "infrastructure_host_provider_failed",
              `Outer could not move your exe.dev account from ${exeRegionLabel(from)} to ${exeRegionLabel(to)}; an exe.dev key made before Outer moved accounts is not allowed to. Run ssh exe.dev set-region ${to} and set up again, or set up in ${exeRegionLabel(from)}. ${refused.message}`,
            ),
          ),
        )
        const moved = yield* accountRegion
        if (moved !== to)
          return yield* refuse(
            "infrastructure_host_provider_failed",
            `exe.dev still makes this account's VMs in ${exeRegionLabel(moved ?? from)} after Outer asked it to move them to ${exeRegionLabel(to)}.`,
          )
        return moved
      })
    const census = () => withApi((api) => api.census)
    const stored = (hostId: InfrastructureHostId) =>
      db
        .select()
        .from(exeHosts)
        .where(eq(exeHosts.hostId, hostId))
        .pipe(
          Effect.flatMap((rows) =>
            rows[0]
              ? Effect.succeed(rows[0])
              : Effect.fail(
                  refuse(
                    "infrastructure_host_not_found",
                    "The host is not owned by this exe.dev provider.",
                  ),
                ),
          ),
        )
    const inspect = (
      row: typeof exeHosts.$inferSelect,
      observed?: ReadonlyArray<ExeVm>,
    ) =>
      Effect.gen(function* () {
        if (row.status === "destroyed")
          return yield* refuse(
            "infrastructure_host_not_found",
            "The owned host has been destroyed.",
          )
        const machines = observed ?? (yield* census())
        const vm = machines.find((entry) => entry.vm_name === row.name)
        if (!vm)
          return yield* refuse(
            "infrastructure_host_not_found",
            "The owned host is absent from exe.dev.",
          )
        if (!vm.tags.includes(`outer-${row.specificationDigest}`))
          return yield* refuse(
            "infrastructure_host_idempotency_conflict",
            "The remote VM does not bind the admitted host specification.",
          )
        const record = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(InfrastructureHostRecord),
        )(row.recordJson)
        if (vm.status !== "running" || vm.region !== record.region)
          return yield* refuse(
            "infrastructure_host_provider_failed",
            "The requested region or running host state is not confirmed by exe.dev.",
          )
        return {
          ...record,
          observedState: "running" as const,
          updatedAt: yield* now,
        }
      })
    const awaitReady = (name: string) =>
      execute(
        `ssh ${argument(name)} ${argument(exeGatewayReadyCheck)}`,
        ReadyAnswerSchema,
      ).pipe(
        Effect.retry(
          Schedule.spaced("5 seconds").pipe(
            Schedule.upTo({ duration: "5 minutes" }),
          ),
        ),
        Effect.mapError(() =>
          refuse(
            "infrastructure_host_provider_failed",
            "The hosted computer joined its network but its gateway did not become ready; retry the same admitted operation.",
          ),
        ),
      )
    const networkAttempt = (input: {
      readonly name: string
      readonly optionId: string
      readonly execKey: InfrastructureHostNetworkRead["execKey"]
      readonly stdin: Uint8Array
    }) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(access.knownHostsRoot, { recursive: true })
          return yield* runOnExeVm({
            door: frontDoor(input.execKey),
            agent: yield* RcMap.get(agents, new ExeAgentKey(input.execKey)),
            vmName: input.name,
            command: exeNetworkCommand(input.optionId),
            stdin: Stream.make(input.stdin),
          })
        }),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          networkFailed(
            `The network setup of ${input.optionId} could not run from this computer: ${cause.message}`,
          ),
        ),
        Effect.flatMap(
          ({
            exitCode,
            stdout,
            stderr,
          }): Effect.Effect<
            ComputerNetworkAnswer,
            ExeSshUnanswered | InfrastructureHostProviderError
          > =>
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(ComputerNetworkAnswerSchema),
            )(lastLine(stdout)).pipe(
              Effect.mapError(() =>
                exitCode === 255
                  ? new ExeSshUnanswered({ said: exeSshLastWords(stderr) })
                  : networkFailed(
                      exitCode === 127
                        ? "The hosted computer's image has no network setup step; make it again from a newer image."
                        : `The network setup of ${input.optionId} on the hosted computer gave no answer (exit ${String(exitCode)}).`,
                    ),
              ),
            ),
        ),
      )
    const keepGatewayUrl = (hostId: InfrastructureHostId, gatewayUrl: string) =>
      Effect.gen(function* () {
        const row = yield* stored(hostId)
        const record = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(InfrastructureHostRecord),
        )(row.recordJson)
        if (record.endpoints.gatewayUrl === gatewayUrl) return
        yield* db
          .update(exeHosts)
          .set({
            recordJson: canonicalJson({
              ...record,
              endpoints: { ...record.endpoints, gatewayUrl },
            }),
          })
          .where(eq(exeHosts.hostId, hostId))
      })
    const settleAnswer = (input: {
      readonly hostId: InfrastructureHostId
      readonly name: string
      readonly host: InfrastructureHostRecord
      readonly answer: ComputerNetworkAnswer
    }) =>
      Effect.gen(function* () {
        if (input.answer.state !== "joined") return input.host
        yield* awaitReady(input.name)
        yield* keepGatewayUrl(input.hostId, input.answer.address)
        return {
          ...input.host,
          endpoints: {
            ...input.host.endpoints,
            gatewayUrl: input.answer.address,
          },
        }
      })
    const joinNetwork = (input: {
      readonly name: string
      readonly network: InfrastructureHostNetworkSetup
      readonly wrapKey: Redacted.Redacted
    }) =>
      addAccessKey(input.network.execKey.publicKey).pipe(
        Effect.andThen(
          networkAttempt({
            name: input.name,
            optionId: input.network.optionId,
            execKey: input.network.execKey,
            stdin: exeNetworkInput({
              wrapKey: input.wrapKey,
              credential: input.network.credential,
            }),
          }).pipe(
            Effect.retry({
              while: (failure) => failure._tag === "ExeSshUnanswered",
              schedule: JOIN_RETRY,
            }),
          ),
        ),
        Effect.mapError((failure) =>
          failure._tag === "ExeSshUnanswered"
            ? networkPending(unansweredMessage(failure))
            : failure,
        ),
      )
    const hostFile = (name: string) =>
      path
        .fromFileUrl(new URL(`../assets/hosted/${name}`, import.meta.url))
        .pipe(Effect.flatMap((file) => fs.readFileString(file)))
    const stockAttempt = (
      name: string,
      execKey: InfrastructureHostExecKey,
      settings: string,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(access.knownHostsRoot, { recursive: true })
          const files = {
            entrypoint: yield* hostFile("gateway-entrypoint.sh"),
            ready: yield* hostFile("gateway-ready.sh"),
            update: yield* hostFile("gateway-update.sh"),
            network: yield* hostFile("gateway-network.sh"),
            settings,
          }
          const script = yield* Effect.try(() => exeStockBootstrapScript(files))
          return yield* runOnExeVm({
            door: frontDoor(execKey),
            agent: yield* RcMap.get(agents, new ExeAgentKey(execKey)),
            vmName: name,
            command: exeAsRoot("sh -s 2>&1"),
            stdin: Stream.make(new TextEncoder().encode(script)),
          })
        }),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          refuse(
            "infrastructure_host_provider_failed",
            `The hosted computer could not be prepared from this computer: ${cause.message}`,
          ),
        ),
        Effect.flatMap(
          ({
            exitCode,
            stdout,
            stderr,
          }): Effect.Effect<
            void,
            ExeSshUnanswered | InfrastructureHostProviderError
          > =>
            exitCode === 0
              ? Effect.void
              : exitCode === 255
                ? Effect.fail(
                    new ExeSshUnanswered({ said: exeSshLastWords(stderr) }),
                  )
                : Effect.fail(
                    refuse(
                      "infrastructure_host_provider_failed",
                      `Preparing the hosted computer exited with ${String(exitCode)}: ${lastLine(stdout)}`,
                    ),
                  ),
        ),
      )
    const prepareStock = (
      name: string,
      execKey: InfrastructureHostExecKey,
      settings: string,
    ) =>
      addAccessKey(execKey.publicKey).pipe(
        Effect.andThen(
          stockAttempt(name, execKey, settings).pipe(
            Effect.retry({
              while: (failure) => failure._tag === "ExeSshUnanswered",
              schedule: JOIN_RETRY,
            }),
          ),
        ),
        Effect.mapError((failure) =>
          failure._tag === "ExeSshUnanswered"
            ? refuse(
                "infrastructure_host_provider_failed",
                `The hosted computer did not accept a connection within three minutes; retry the same operation.${failure.said === null ? "" : ` ssh said ${failure.said}`}`,
              )
            : failure,
        ),
      )
    const receipt = (input: {
      hostId: InfrastructureHostId
      name: string
      requestId: string
      op: InfrastructureHostOpReceipt["op"]
    }) =>
      Effect.gen(function* () {
        const at = yield* now
        const inputDigest = yield* hash(canonicalJson(input))
        const opId = `exe-host-op:${yield* hash(canonicalJson({ hostId: input.hostId, requestId: input.requestId, op: input.op }))}`
        const value = {
          opId,
          op: input.op,
          hostId: input.hostId,
          providerRef: input.name,
          startedAt: at,
          completedAt: at,
          outcome: "ok" as const,
          providerRequestIds: [input.name],
        }
        yield* db
          .insert(exeHostReceipts)
          .values({ opId, inputDigest, receiptJson: canonicalJson(value) })
          .onConflictDoNothing()
        const retained = (yield* db
          .select()
          .from(exeHostReceipts)
          .where(eq(exeHostReceipts.opId, opId)))[0]
        if (!retained || retained.inputDigest !== inputDigest)
          return yield* refuse(
            "infrastructure_host_idempotency_conflict",
            "A retained provider receipt cannot change its admitted operation.",
          )
        return yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(InfrastructureHostOpReceipt),
        )(retained.receiptJson)
      })
    const boundary = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause instanceof InfrastructureHostProviderError
            ? cause
            : refuse(
                "infrastructure_host_provider_failed",
                "The exe.dev host operation could not be reconciled; retry the same admitted operation.",
              ),
        ),
      )
    return InfrastructureHostProvider.of({
      configureWebhooks: (input) =>
        boundary(
          gate.withPermits(1)(
            Effect.gen(function* () {
              const row = yield* stored(input.hostId)
              const host = yield* inspect(row)
              const url = `https://${row.name}.exe.xyz`
              const save = (
                webhooks: NonNullable<InfrastructureHostRecord["webhooks"]>,
              ) => {
                const updated = { ...host, webhooks }
                return db
                  .update(exeHosts)
                  .set({ recordJson: canonicalJson(updated) })
                  .where(eq(exeHosts.hostId, input.hostId))
                  .pipe(Effect.as(updated))
              }
              yield* save({ enabled: input.enabled, status: "pending" })
              let exposedPublicly = false
              const setup = Effect.gen(function* () {
                yield* withApi((api) =>
                  api.text(`share set-private ${argument(row.name)}`),
                )
                if (!input.enabled)
                  return yield* save({ enabled: false, status: "disabled" })
                yield* withApi((api) =>
                  api.text(
                    `share port ${argument(row.name)} ${WEBHOOK_RECEIVER_PORT}`,
                  ),
                )
                yield* withApi((api) =>
                  api.text(`share set-public ${argument(row.name)}`),
                )
                exposedPublicly = true
                const response = yield* http
                  .execute(
                    HttpClientRequest.get(`${url}/gateway/v1/webhooks/health`),
                  )
                  .pipe(Effect.timeout("10 seconds"))
                const health = yield* response.json.pipe(
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(
                      Schema.Struct({
                        receiver: Schema.Literal(WEBHOOKS_RECEIVER_VERSION),
                      }),
                    ),
                  ),
                )
                if (
                  response.status !== 200 ||
                  health.receiver !== WEBHOOKS_RECEIVER_VERSION
                )
                  return yield* refuse(
                    "infrastructure_host_provider_failed",
                    "The public webhook listener did not answer its readiness check.",
                  )
                const blocked = yield* http
                  .execute(
                    HttpClientRequest.get(
                      `${url}/gateway/v1/internal/users/me`,
                    ),
                  )
                  .pipe(Effect.timeout("10 seconds"))
                if (blocked.status !== 403)
                  return yield* refuse(
                    "infrastructure_host_provider_failed",
                    "The public listener did not block gateway management routes.",
                  )
                exposedPublicly = false
                return yield* save({ enabled: true, status: "ready", url })
              }).pipe(
                Effect.onInterrupt(() =>
                  exposedPublicly
                    ? withApi((api) =>
                        api.text(`share set-private ${argument(row.name)}`),
                      ).pipe(
                        Effect.result,
                        Effect.flatMap((closed) =>
                          save({
                            enabled: input.enabled,
                            status: "failed",
                            message:
                              closed._tag === "Success"
                                ? "Webhook setup was interrupted and returned to private access."
                                : "Webhook setup was interrupted; returning it to private access also failed. Inspect the VM's sharing settings.",
                          }).pipe(Effect.ignore),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.provideService(FetchHttpClient.RequestInit, {
                  redirect: "manual",
                }),
              )
              return yield* setup.pipe(
                Effect.catch(() =>
                  Effect.gen(function* () {
                    const closed = yield* withApi((api) =>
                      api.text(`share set-private ${argument(row.name)}`),
                    ).pipe(Effect.result)
                    return yield* save({
                      enabled: input.enabled,
                      status: "failed",
                      message:
                        closed._tag === "Success"
                          ? "Webhook exposure could not be verified and was returned to private access. Retry setup after the hosted gateway supports the webhook listener."
                          : "Webhook exposure could not be verified; returning it to private access also failed. Inspect the VM's sharing settings before retrying.",
                    })
                  }),
                ),
              )
            }),
          ),
        ),
      capabilities: () =>
        accountRegion.pipe(
          Effect.map((region) =>
            capabilitiesOf(region === null ? [] : [region]),
          ),
          Effect.orElseSucceed(() => capabilitiesOf([])),
        ),
      getHost: (hostId) =>
        boundary(stored(hostId).pipe(Effect.flatMap(inspect))),
      listHosts: (filter) =>
        boundary(
          Effect.gen(function* () {
            const held: Array<typeof exeHosts.$inferSelect> = []
            for (const row of yield* db.select().from(exeHosts)) {
              if (row.status === "destroyed") continue
              const labels = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(LabelsSchema),
              )(row.labelsJson)
              if (
                Object.entries(filter?.labels ?? {}).every(
                  ([key, value]) => labels[key] === value,
                )
              )
                held.push(row)
            }
            if (held.length === 0) return []
            const observed = yield* census()
            const hosts: Array<InfrastructureHostRecord> = []
            for (const row of held)
              hosts.push(
                yield* inspect(row, observed).pipe(
                  Effect.catchTag(
                    "InfrastructureHostProviderError",
                    (refused) =>
                      Effect.gen(function* () {
                        const record = yield* Schema.decodeUnknownEffect(
                          Schema.fromJsonString(InfrastructureHostRecord),
                        )(row.recordJson)
                        return {
                          ...record,
                          observedState:
                            refused.code === "infrastructure_host_not_found"
                              ? ("destroyed" as const)
                              : ("provisioning" as const),
                          updatedAt: yield* now,
                        }
                      }),
                  ),
                ),
              )
            return hosts
          }),
        ),
      provisionHost: (raw, network) =>
        boundary(
          gate.withPermits(1)(
            Effect.gen(function* () {
              const region = yield* accountRegion
              const spec = yield* Schema.decodeUnknownEffect(
                InfrastructureHostSpec,
                { onExcessProperty: "error" },
              )(raw)
              const name = `outer-${(yield* hash(spec.hostId)).slice(0, 32)}`
              const stock = spec.imageRef === INFRASTRUCTURE_HOST_STOCK_IMAGE
              const settings = {
                ...spec.bootstrap.environment,
                OUTER_GATEWAY_WEBHOOK_PORT: String(WEBHOOK_RECEIVER_PORT),
              }
              const script = exeGatewaySetupScript(settings)
              if (
                (!stock && !/@sha256:[a-f0-9]{64}$/u.test(spec.imageRef)) ||
                spec.network.publicIpv4 ||
                !NETWORK_OPTION_ID.test(network.optionId) ||
                Object.keys(spec.bootstrap.environment).some(
                  (setting) => !SETTING_NAME.test(setting),
                ) ||
                (network.credential !== undefined &&
                  /[\0\r\n]/u.test(Redacted.value(network.credential))) ||
                Object.values(spec.bootstrap.environment).some((value) =>
                  /[\0\r\n]/u.test(value),
                ) ||
                (!stock && new TextEncoder().encode(script).length > 10_240)
              )
                return yield* refuse(
                  "infrastructure_host_operation_unsupported",
                  "exe.dev provisioning needs a private host, a digest-pinned image, a network option id, a single-line credential, and single-line gateway settings in a bootstrap script of at most 10 KiB.",
                )
              if (region !== null && spec.region !== region)
                yield* moveAccount(region, spec.region)
              const digest = yield* hash(canonicalJson(spec))
              const at = yield* now
              const record: InfrastructureHostRecord = {
                hostId: spec.hostId,
                provider: "exe.dev",
                providerHostRef: name,
                observedState: "provisioning",
                region: spec.region,
                size: spec.size,
                imageRef: spec.imageRef,
                capacity: spec.capacity ?? EXE_PLAN_DEFAULT_CAPACITY,
                labels: stock
                  ? {
                      ...spec.labels,
                      [INFRASTRUCTURE_HOST_GATEWAY_TARGET_LABEL]:
                        EXE_STOCK_GATEWAY_TARGET,
                    }
                  : spec.labels,
                endpoints: {},
                createdAt: at,
                updatedAt: at,
              }
              yield* db
                .insert(exeHosts)
                .values({
                  hostId: spec.hostId,
                  name,
                  specificationDigest: digest,
                  recordJson: canonicalJson(record),
                  labelsJson: canonicalJson(spec.labels),
                  status: "admitted",
                })
                .onConflictDoNothing()
              const row = yield* stored(spec.hostId)
              if (
                row.specificationDigest !== digest ||
                row.status === "destroyed"
              )
                return yield* refuse(
                  "infrastructure_host_idempotency_conflict",
                  "A host identity cannot be reused for a changed or destroyed specification.",
                )
              const machines = yield* census()
              if (!machines.some((vm) => vm.vm_name === name)) {
                yield* perform(
                  [
                    "new",
                    "--json",
                    "--no-email",
                    `--name=${argument(name)}`,
                    ...EXE_SIZE_FLAGS[spec.size],
                    ...(stock ? [] : [`--image=${argument(spec.imageRef)}`]),
                    `--tag=${argument(`outer-${digest}`)}`,
                    ...(stock ? [] : [`--setup-script=${argument(script)}`]),
                  ].join(" "),
                )
              }
              const made = (yield* census()).find((vm) => vm.vm_name === name)
              const madeCapacity =
                made === undefined ? undefined : capacityOfVm(made)
              if (
                made !== undefined &&
                (made.region !== record.region ||
                  (madeCapacity !== undefined &&
                    canonicalJson(madeCapacity) !==
                      canonicalJson(record.capacity)))
              )
                yield* db
                  .update(exeHosts)
                  .set({
                    recordJson: canonicalJson({
                      ...(yield* Schema.decodeUnknownEffect(
                        Schema.fromJsonString(InfrastructureHostRecord),
                      )((yield* stored(spec.hostId)).recordJson)),
                      region: made.region,
                      capacity: madeCapacity ?? record.capacity,
                    }),
                  })
                  .where(eq(exeHosts.hostId, spec.hostId))
              const running = yield* inspect(yield* stored(spec.hostId))
              if (stock)
                yield* prepareStock(
                  name,
                  network.execKey,
                  exeGatewaySettings(settings).join("\n"),
                )
              const wrapKey = yield* crypto
                .randomBytes(32)
                .pipe(Effect.map((bytes) => Redacted.make(Hex.encode(bytes))))
              const answer = yield* joinNetwork({ name, network, wrapKey })
              const host = yield* settleAnswer({
                hostId: spec.hostId,
                name,
                host: running,
                answer,
              })
              return {
                host,
                receipt: yield* receipt({
                  hostId: spec.hostId,
                  name,
                  requestId: spec.requestId,
                  op: "provision_host",
                }),
                network: answer,
              }
            }),
          ),
        ),
      networkStatus: (hostId, network) =>
        boundary(
          Effect.gen(function* () {
            const row = yield* stored(hostId)
            const host = yield* inspect(row)
            const answer = yield* networkAttempt({
              name: row.name,
              optionId: network.optionId,
              execKey: network.execKey,
              stdin: exeNetworkInput({
                wrapKey: undefined,
                credential: undefined,
              }),
            }).pipe(
              Effect.catchTag("ExeSshUnanswered", (unanswered) =>
                Effect.succeed<ComputerNetworkAnswer>({
                  state: "starting",
                  message: unansweredMessage(unanswered),
                }),
              ),
            )
            return {
              host: yield* settleAnswer({
                hostId,
                name: row.name,
                host,
                answer,
              }),
              network: answer,
            }
          }),
        ),
      startHost: (hostId, requestId) =>
        boundary(
          Effect.gen(function* () {
            const row = yield* stored(hostId)
            const host = yield* inspect(row)
            yield* awaitReady(row.name)
            return {
              host,
              receipt: yield* receipt({
                hostId,
                name: row.name,
                requestId,
                op: "start_host",
              }),
            }
          }),
        ),
      updateHost: (hostId, update) =>
        boundary(
          gate.withPermits(1)(
            Effect.gen(function* () {
              const row = yield* stored(hostId)
              const host = yield* inspect(row)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* fs.makeDirectory(access.knownHostsRoot, {
                    recursive: true,
                  })
                  const door = frontDoor(update.execKey)
                  const agent = yield* RcMap.get(
                    agents,
                    new ExeAgentKey(update.execKey),
                  )
                  const target = update.step.target
                  const steps = exeGatewayUpdateSteps({
                    target,
                    probationSeconds: update.step.probationSeconds,
                  })
                  const attempt = (
                    step: string,
                    command: string,
                    stdin: Stream.Stream<Uint8Array, PlatformError>,
                  ) =>
                    runOnExeVm({
                      door,
                      agent,
                      vmName: row.name,
                      command,
                      stdin,
                    }).pipe(
                      Effect.flatMap(
                        ({
                          exitCode,
                        }): Effect.Effect<
                          void,
                          "dropped" | InfrastructureHostProviderError
                        > =>
                          exitCode === 0
                            ? Effect.void
                            : exitCode === 255 ||
                                (step === "part" && exitCode === 74)
                              ? Effect.fail("dropped")
                              : Effect.fail(updateStepRefused(step, exitCode)),
                      ),
                    )
                  const sent = (
                    step: string,
                    command: string,
                    bytes: Uint8Array | undefined,
                  ) =>
                    attempt(
                      step,
                      command,
                      bytes === undefined ? Stream.empty : Stream.make(bytes),
                    ).pipe(
                      Effect.retry({
                        while: (failure) => failure === "dropped",
                        schedule: Schedule.spaced("2 seconds").pipe(
                          Schedule.upTo({ duration: "2 minutes" }),
                        ),
                      }),
                      Effect.mapError((failure) =>
                        failure === "dropped"
                          ? refuse(
                              "infrastructure_host_provider_failed",
                              "The connection to the hosted computer kept dropping while this computer sent it Outer; retry the same operation.",
                            )
                          : failure,
                      ),
                    )
                  const name = exeGatewayTargetName(target)
                  const sendPart = (index: number, bytes: Uint8Array) =>
                    crypto.digest("SHA-256", bytes).pipe(
                      Effect.mapError(() =>
                        refuse(
                          "infrastructure_host_provider_failed",
                          "A part of the Linux Gateway could not be digested on this computer.",
                        ),
                      ),
                      Effect.flatMap((digest) =>
                        sent(
                          "part",
                          exeGatewayUpdateCommand(
                            "part",
                            name,
                            String(index),
                            Hex.encode(digest),
                          ),
                          bytes,
                        ),
                      ),
                    )
                  yield* sent("begin", steps.begin, undefined)
                  const fetched =
                    steps.fetch === undefined
                      ? false
                      : yield* runOnExeVm({
                          door,
                          agent,
                          vmName: row.name,
                          command: steps.fetch.command,
                          stdin: Stream.make(
                            new TextEncoder().encode(steps.fetch.wanted),
                          ),
                        }).pipe(Effect.map(({ exitCode }) => exitCode === 0))
                  if (!fetched) yield* sent("begin", steps.begin, undefined)
                  const held = yield* (
                    fetched ? Stream.empty : Stream.fromIterable(steps.frames)
                  ).pipe(
                    Stream.flatMap((frame) =>
                      Stream.concat(
                        Stream.make(new TextEncoder().encode(frame.header)),
                        fs.stream(path.join(target.root, frame.file.path)),
                      ),
                    ),
                    Stream.runFoldEffect(
                      (): ExePartsHeld => ({
                        index: 0,
                        pending: [],
                        size: 0,
                      }),
                      (state, chunk) =>
                        Effect.gen(function* () {
                          state.pending.push(chunk)
                          state.size += chunk.byteLength
                          while (state.size >= EXE_PART_BYTES) {
                            const joined = joinBytes(state.pending, state.size)
                            yield* sendPart(
                              state.index,
                              joined.subarray(0, EXE_PART_BYTES),
                            )
                            const rest = joined.subarray(EXE_PART_BYTES)
                            state.index += 1
                            state.pending = rest.byteLength === 0 ? [] : [rest]
                            state.size = rest.byteLength
                          }
                          return state
                        }),
                    ),
                  )
                  if (held.size > 0)
                    yield* sendPart(
                      held.index,
                      joinBytes(held.pending, held.size),
                    )
                  if (!fetched)
                    yield* sent(
                      "assemble",
                      exeGatewayUpdateCommand(
                        "assemble",
                        name,
                        String(held.index + (held.size > 0 ? 1 : 0)),
                      ),
                      undefined,
                    )
                  const exitOf = (
                    command: string,
                    stdin: Stream.Stream<Uint8Array, PlatformError>,
                  ) =>
                    runOnExeVm({
                      door,
                      agent,
                      vmName: row.name,
                      command,
                      stdin,
                    }).pipe(Effect.map((ended) => Number(ended.exitCode)))
                  const installing = exitOf(
                    steps.install,
                    Stream.make(new TextEncoder().encode(steps.roster)),
                  )
                  const placed = exitOf(
                    exeAsRoot(
                      `test "$(readlink -f ${GATEWAY_INSTALL_ROOT}/gateway)" = ${GATEWAY_INSTALL_ROOT}/targets/${name}`,
                    ),
                    Stream.empty,
                  )
                  let installed = yield* installing
                  for (
                    let tries = 0;
                    installed === SSH_CONNECTION_LOST && tries < 3;
                    tries += 1
                  ) {
                    yield* Effect.sleep("2 seconds")
                    const check = yield* placed
                    installed =
                      check === 0
                        ? 0
                        : check === SSH_CONNECTION_LOST
                          ? SSH_CONNECTION_LOST
                          : yield* installing
                  }
                  if (installed !== 0)
                    yield* Effect.fail(updateStepRefused("install", installed))
                  let started = SSH_CONNECTION_LOST
                  for (
                    let tries = 0;
                    started === SSH_CONNECTION_LOST && tries < 4;
                    tries += 1
                  ) {
                    if (tries > 0) yield* Effect.sleep("2 seconds")
                    started = yield* exitOf(
                      exeAsRoot(exeStockStartCommand),
                      Stream.empty,
                    )
                  }
                  if (started !== 0)
                    yield* Effect.fail(updateStepRefused("start", started))
                  return yield* Effect.void
                }),
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.provideService(
                  ChildProcessSpawner.ChildProcessSpawner,
                  spawner,
                ),
                Effect.mapError((cause) =>
                  cause instanceof InfrastructureHostProviderError
                    ? cause
                    : refuse(
                        "infrastructure_host_provider_failed",
                        `The update of the hosted computer could not reach it from this computer: ${cause.message}`,
                      ),
                ),
              )
              yield* awaitReady(row.name)
              return {
                host,
                receipt: yield* receipt({
                  hostId,
                  name: row.name,
                  requestId: update.requestId,
                  op: "update_host",
                }),
              }
            }),
          ),
        ),
      stopHost: unsupported,
      reimageHost: unsupported,
      destroyHost: (hostId, requestId) =>
        boundary(
          gate.withPermits(1)(
            Effect.gen(function* () {
              const row = yield* stored(hostId)
              if (row.status !== "destroyed") {
                const machines = yield* census()
                const target = machines.find((vm) => vm.vm_name === row.name)
                if (target !== undefined) {
                  if (!target.tags.includes(`outer-${row.specificationDigest}`))
                    return yield* refuse(
                      "infrastructure_host_provider_failed",
                      `exe.dev VM ${row.name} does not carry this computer's ownership tag; refusing to destroy it.`,
                    )
                  yield* perform(`rm ${argument(row.name)}`)
                }
                if ((yield* census()).some((vm) => vm.vm_name === row.name))
                  return yield* refuse(
                    "infrastructure_host_provider_failed",
                    "exe.dev has not confirmed host removal.",
                  )
                yield* db
                  .update(exeHosts)
                  .set({ status: "destroyed" })
                  .where(eq(exeHosts.hostId, hostId))
              }
              const computerId = (yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(LabelsSchema),
              )(row.labelsJson).pipe(
                Effect.orElseSucceed(
                  (): Readonly<Record<string, string>> => ({}),
                ),
              ))[INFRASTRUCTURE_HOST_COMPUTER_LABEL]
              if (computerId !== undefined) {
                const computerTag = `outer-computer-${(yield* hash(canonicalJson(exeSandboxComputerTagSource(computerId)))).slice(0, 16)}`
                for (const vm of yield* census())
                  if (
                    vm.tags.includes(EXE_SANDBOX_VM_TAG) &&
                    vm.tags.includes(computerTag)
                  )
                    yield* perform(`rm ${argument(vm.vm_name)}`).pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning(
                          `exe.dev did not remove ${vm.vm_name}, a sandbox VM the removed computer made; remove it on exe.dev: ${cause.message}`,
                        ),
                      ),
                    )
              }
              return yield* receipt({
                hostId,
                name: row.name,
                requestId,
                op: "destroy_host",
              })
            }),
          ),
        ),
    })
  })

export const exeHostRecordsProvider = (access: ExeHostAccess) =>
  Layer.effect(
    InfrastructureHostProvider,
    makeExeInfrastructureHostProvider(access),
  )

export const exeInfrastructureHostProvider = Layer.effect(
  InfrastructureHostProvider,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const layerScope = yield* Effect.scope
    const lock = yield* Semaphore.make(1)
    type OpenedHostRecords = {
      readonly filename: string
      readonly scope: Scope.Closeable
      readonly provider: InfrastructureHostProviderApi
      active: number
      closing: boolean
    }
    const opened = yield* Ref.make<OpenedHostRecords | null>(null)
    const connection = yield* Ref.make<InfrastructureHostConnection | null>(
      null,
    )
    const token = Effect.gen(function* () {
      const held = yield* Ref.get(connection)
      if (held?.credential !== undefined) return held.credential
      return Redacted.make(yield* Config.String("OUTER_EXE_TOKEN"))
    }).pipe(Effect.mapError(notConnected))
    const releaseOpened = (entry: OpenedHostRecords) =>
      Semaphore.withPermits(
        lock,
        1,
      )(
        Effect.gen(function* () {
          entry.active = Math.max(0, entry.active - 1)
          if (entry.closing && entry.active === 0)
            yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore)
        }),
      )
    const retirePrevious = (previous: OpenedHostRecords | null) =>
      Effect.gen(function* () {
        if (previous === null) return
        previous.closing = true
        if (previous.active === 0)
          yield* Scope.close(previous.scope, Exit.void).pipe(Effect.ignore)
      })
    const acquireHostRecords = Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const configured = yield* Effect.gen(function* () {
          return yield* Config.String("OUTER_EXE_HOST_DATABASE").pipe(
            Config.option,
          )
        }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
        const held = yield* Ref.get(connection)
        const filename = Option.isSome(configured)
          ? configured.value
          : held === null
            ? null
            : path.join(held.stateRoot, EXE_HOST_RECORDS_FILE)
        const previous = yield* Ref.get(opened)
        if (filename === null) {
          yield* Ref.set(opened, null)
          yield* retirePrevious(previous)
          return null
        }
        if (previous?.filename === filename && !previous.closing) {
          previous.active += 1
          return previous
        }
        yield* Ref.set(opened, null)
        yield* retirePrevious(previous)
        const scope = yield* Scope.fork(layerScope)
        const provider = yield* Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(filename), { recursive: true })
          const built = yield* Layer.buildWithScope(
            exeHostRecordsProvider({
              ssh: "ssh",
              knownHostsRoot: path.join(
                path.dirname(filename),
                "exe-known-hosts",
              ),
              token,
            }).pipe(
              Layer.provide(BunSqliteClient.layer({ filename })),
              Layer.provide(FetchHttpClient.layer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(BunServices.layer),
            ),
            scope,
          )
          return Context.get(built, InfrastructureHostProvider)
        }).pipe(
          Effect.onError(() => Scope.close(scope, Exit.void)),
          Effect.mapError(() =>
            refuse(
              "infrastructure_host_provider_failed",
              "The exe.dev host records could not be opened.",
            ),
          ),
        )
        const entry: OpenedHostRecords = {
          filename,
          scope,
          provider,
          active: 1,
          closing: false,
        }
        yield* Ref.set(opened, entry)
        return entry
      }),
    )
    const withHostRecords = <A>(
      operation: (
        provider: InfrastructureHostProviderApi | null,
      ) => Effect.Effect<A, InfrastructureHostProviderError>,
    ) =>
      Effect.acquireUseRelease(
        acquireHostRecords,
        (entry) => operation(entry === null ? null : entry.provider),
        (entry) => (entry === null ? Effect.void : releaseOpened(entry)),
      )
    const connected = <A>(
      operation: (
        provider: InfrastructureHostProviderApi,
      ) => Effect.Effect<A, InfrastructureHostProviderError>,
    ) =>
      withHostRecords((provider) =>
        provider === null ? Effect.fail(notConnected()) : operation(provider),
      )
    return InfrastructureHostProvider.of({
      connect: (held) =>
        Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            yield* Ref.set(connection, held)
            if (held === null) {
              const previous = yield* Ref.get(opened)
              yield* Ref.set(opened, null)
              yield* retirePrevious(previous)
            }
          }),
        ),
      capabilities: () =>
        withHostRecords((provider) =>
          provider === null
            ? Effect.succeed(capabilitiesOf([]))
            : provider.capabilities(),
        ).pipe(Effect.orElseSucceed(() => capabilitiesOf([]))),
      listHosts: (filter) =>
        withHostRecords((provider) =>
          provider === null ? Effect.succeed([]) : provider.listHosts(filter),
        ),
      getHost: (hostId) => connected((provider) => provider.getHost(hostId)),
      provisionHost: (spec, network) =>
        connected((provider) => provider.provisionHost(spec, network)),
      networkStatus: (hostId, network) =>
        connected((provider) => provider.networkStatus(hostId, network)),
      startHost: (hostId, requestId) =>
        connected((provider) => provider.startHost(hostId, requestId)),
      stopHost: (hostId, requestId) =>
        connected((provider) => provider.stopHost(hostId, requestId)),
      reimageHost: (hostId, patch, requestId) =>
        connected((provider) => provider.reimageHost(hostId, patch, requestId)),
      updateHost: (hostId, update) =>
        connected((provider) => provider.updateHost(hostId, update)),
      destroyHost: (hostId, requestId) =>
        connected((provider) => provider.destroyHost(hostId, requestId)),
    })
  }),
).pipe(Layer.provide(BunServices.layer))

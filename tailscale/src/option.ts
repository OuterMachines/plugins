import { randomBytes } from "node:crypto"
import {
  NetworkOptionError,
  type NetworkOption,
  type NetworkOptionOpen,
  type NetworkOptionSession,
  type NetworkOptionStatus,
} from "@outer/services/network-option"
import {
  Clock,
  Duration,
  Effect,
  Option,
  Path,
  Ref,
  Schedule,
  Schema,
} from "effect"
import {
  type TailnetAdmit,
  TailnetAdmitSchema,
  type TailnetHelper,
  type TailnetHelperState,
  type TailnetHelperStatus,
  tailnetHelper,
} from "#tailscale/local-api"

export const TAILSCALE_SIGN_OUT_ACTION = "sign-out"
export const TAILSCALE_ADMIN_DNS_PAGE = "https://login.tailscale.com/admin/dns"
export const TAILSCALE_ADMIN_MACHINES_PAGE =
  "https://login.tailscale.com/admin/machines"

const CONTROL_SOCKET_NAME = "tailnet.sock"
const UNIX_SOCKET_PATH_LIMIT = 103
const DEVICE_LABEL_LIMIT = 63
const DEVICE_SUFFIX = "-outer"
const HELPER_READY_WITHIN = Duration.seconds(30)

const configuration = (message: string) =>
  new NetworkOptionError({ code: "configuration", message })

function dnsLabel(text: string) {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, DEVICE_LABEL_LIMIT)
    .replace(/-+$/u, "")
}

export function tailscaleDeviceName(
  chosen: string,
  computerName: string,
): string {
  const named = dnsLabel(chosen)
  if (named !== "") return named
  const computer = dnsLabel(computerName.split(".")[0] ?? "")
    .slice(0, DEVICE_LABEL_LIMIT - DEVICE_SUFFIX.length)
    .replace(/-+$/u, "")
  return computer === "" ? "outer" : `${computer}${DEVICE_SUFFIX}`
}

const textSetting = (value: Schema.Json | undefined) =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(value), () => "")

const admitSetting = (value: Schema.Json | undefined): TailnetAdmit =>
  Option.getOrElse(
    Schema.decodeUnknownOption(TailnetAdmitSchema)(value),
    () => "same-user" as const,
  )

type Chosen = {
  readonly hostname: string
  readonly admit: TailnetAdmit
}

function chosenOf(input: NetworkOptionOpen, settings: Schema.JsonObject) {
  return {
    hostname: tailscaleDeviceName(
      textSetting(settings.deviceName),
      input.computer.displayName,
    ),
    admit: admitSetting(settings.admit),
  } satisfies Chosen
}

function expired(status: TailnetHelperStatus, now: number) {
  if (status.keyExpiry === null) return false
  const at = Date.parse(status.keyExpiry)
  return Number.isFinite(at) && at <= now
}

type ReadyStatus = Extract<NetworkOptionStatus, { readonly state: "ready" }>

const TAGGED_NOTE =
  "This device is tagged in your tailnet, so it has no owner: Outer admits any device your tailnet's access rules let through, whatever Who may connect says."

const deviceLabel = (dnsName: string) => dnsName.split(".")[0] ?? dnsName

function relayedNote(status: TailnetHelperStatus) {
  const relayed = status.peers
    .filter((peer) => peer.path === "relayed")
    .map((peer) => deviceLabel(peer.dnsName))
  if (relayed.length === 0) return []
  const named =
    relayed.length === 1
      ? relayed[0]
      : `${relayed.slice(0, -1).join(", ")} and ${relayed.at(-1)}`
  return [
    `Traffic between this computer and ${named} goes through Tailscale's relay instead of directly, which is slower. Tailscale moves it to a direct path by itself when the two networks allow one.`,
  ]
}

const TAILNET_NETWORKS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]
const IPV4_ADDRESS = /^\d{1,3}(\.\d{1,3}){3}$/u

function deviceHosts(status: TailnetHelperStatus, dnsName: string) {
  return (status.addresses ?? [])
    .filter((address) => IPV4_ADDRESS.test(address))
    .map((address) => ({
      address,
      label: `Tailscale ${deviceLabel(dnsName)}, Outer's own device`,
      routeKind: "tailnet" as const,
    }))
}

function tailnetDomains(dnsName: string) {
  const separator = dnsName.indexOf(".")
  return separator < 0 ? [] : [dnsName.slice(separator + 1).toLowerCase()]
}

type DescribeInput = {
  readonly status: TailnetHelperStatus
  readonly hostname: string
  readonly proxyToken: string
  readonly joinsWithKey: boolean
  readonly now: number
}

const SIGNED_IN_BACKENDS: ReadonlySet<string> = new Set([
  "Starting",
  "Running",
  "NeedsMachineAuth",
])

function signedInDevice(status: TailnetHelperStatus, now: number) {
  return SIGNED_IN_BACKENDS.has(status.backend) && !expired(status, now)
}

export function tailscaleStatus(input: DescribeInput): NetworkOptionStatus {
  return {
    ...describeStatus(input),
    actions: signedInDevice(input.status, input.now)
      ? [TAILSCALE_SIGN_OUT_ACTION]
      : [],
  }
}

function describeStatus(input: DescribeInput): NetworkOptionStatus {
  const { status } = input
  const device = status.dnsName ?? input.hostname
  if (expired(status, input.now))
    return status.authUrl === null
      ? {
          state: "starting",
          message:
            "This computer's Tailscale sign-in has lapsed; Outer is asking Tailscale for a new sign-in link.",
        }
      : {
          state: "needs_you",
          url: status.authUrl,
          message: `This computer's Tailscale sign-in has lapsed, so your devices no longer reach Outer at ${device}. Open the link and sign in to Tailscale again to bring it back.`,
        }
  if (status.backend === "NeedsLogin")
    return status.authUrl === null
      ? {
          state: "starting",
          message: input.joinsWithKey
            ? `Joining your tailnet as ${input.hostname} with the auth key.`
            : "Asking Tailscale for a sign-in link.",
        }
      : {
          state: "needs_you",
          url: status.authUrl,
          message: `Open the link and sign in to Tailscale. This computer then joins your tailnet as ${input.hostname}, and your devices on it reach Outer at its https address.`,
        }
  if (status.backend === "NeedsMachineAuth")
    return {
      state: "needs_you",
      url: TAILSCALE_ADMIN_MACHINES_PAGE,
      message: `An administrator of your tailnet must approve ${device} in Tailscale's admin console before Outer can serve on it.`,
    }
  if (status.backend !== "Running" || status.dnsName === null)
    return { state: "starting", message: "Connecting to your tailnet." }
  if ((status.certDomains ?? []).length === 0 || !status.magicDNS)
    return {
      state: "needs_you",
      url: TAILSCALE_ADMIN_DNS_PAGE,
      message: `Turn on ${status.magicDNS ? "" : "MagicDNS and "}HTTPS Certificates for your tailnet on Tailscale's DNS page, so Outer can serve this computer at https://${status.dnsName}. Outer starts serving by itself once they are on.`,
    }
  if (!status.certificateReady)
    return {
      state: "starting",
      message:
        status.certificateError === null
          ? `Getting the https certificate for ${status.dnsName} from Tailscale.`
          : `Tailscale has not issued the https certificate for ${status.dnsName} yet (${status.certificateError}); Outer asks again.`,
    }
  if (!status.serving || status.proxyPort === null)
    return {
      state: "starting",
      message: `Starting to serve at https://${status.dnsName}.`,
    }
  const served = {
    state: "ready" as const,
    listen: [],
    addresses: [
      {
        url: `https://${status.dnsName}`,
        label: `Tailscale ${status.dnsName}`,
        trust: "public-certificate" as const,
        routeKind: "tailnet" as const,
      },
    ],
    dial: {
      kind: "http-proxy" as const,
      url: `http://127.0.0.1:${status.proxyPort}`,
      authorization: `Bearer ${input.proxyToken}`,
      reaches: {
        domains: tailnetDomains(status.dnsName),
        networks: TAILNET_NETWORKS,
      },
    },
    hosts: deviceHosts(status, status.dnsName),
  } satisfies ReadyStatus
  const notes = [
    ...(status.tagged ? [TAGGED_NOTE] : []),
    ...relayedNote(status),
  ]
  const noted: ReadyStatus = notes.length === 0 ? served : { ...served, notes }
  return status.tagged || status.keyExpiry === null
    ? noted
    : { ...noted, renewBy: status.keyExpiry }
}

const MACHINE_KEY_PATTERN = /^privkey:[0-9a-f]{64}$/u
const MACHINE_KEY_STATE_KEY = "_machinekey"
const NEW_DEVICE_RISK =
  "so Tailscale may count this computer as a new device when you sign in"

const decodeStateDocument = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const stateDocument = (state: string) =>
  decodeStateDocument(Buffer.from(state, "base64").toString("utf8"))

function holdsMachineKey(state: string) {
  return Option.match(stateDocument(state), {
    onNone: () => false,
    onSome: (document) => Object.hasOwn(document, MACHINE_KEY_STATE_KEY),
  })
}

function keptMachineKey(kept: string) {
  return Option.match(stateDocument(kept), {
    onNone: () => false,
    onSome: (document) => {
      const machine = document[MACHINE_KEY_STATE_KEY]
      return (
        typeof machine === "string" &&
        MACHINE_KEY_PATTERN.test(
          Buffer.from(machine, "base64").toString("utf8"),
        )
      )
    },
  })
}

function withNote(
  status: NetworkOptionStatus,
  note: string | null,
): NetworkOptionStatus {
  if (note === null) return status
  if (status.state === "ready")
    return { ...status, notes: [...(status.notes ?? []), note] }
  if (status.state === "needs_you")
    return { ...status, message: `${status.message} ${note}` }
  if (status.state === "starting")
    return {
      ...status,
      message:
        status.message === undefined ? note : `${status.message} ${note}`,
    }
  return status
}

const awaitHelper = (helper: TailnetHelper) =>
  helper.status.pipe(
    Effect.retry(Schedule.spaced(Duration.millis(50))),
    Effect.timeoutOrElse({
      duration: HELPER_READY_WITHIN,
      orElse: () =>
        Effect.fail(
          new NetworkOptionError({
            code: "helper",
            message: `Tailscale's helper did not open its control socket within ${Duration.format(HELPER_READY_WITHIN)}.`,
          }),
        ),
    }),
  )

export const networkOption: NetworkOption = {
  open: (input) =>
    Effect.gen(function* () {
      const front = input.forward
      if (front === undefined)
        return yield* configuration(
          "Outer gave Tailscale no entrance to bring connections into.",
        )
      const socket = yield* Path.Path.pipe(
        Effect.map((path) => path.join(input.directory, CONTROL_SOCKET_NAME)),
        Effect.provide(Path.layer),
      )
      if (Buffer.byteLength(socket) > UNIX_SOCKET_PATH_LIMIT)
        return yield* configuration(
          `Tailscale's control socket ${socket} is longer than a unix socket path may be.`,
        )
      yield* input.spawn(["--socket", socket])
      const helper = tailnetHelper(socket)
      yield* awaitHelper(helper)
      const chosen = yield* Ref.make(chosenOf(input, input.settings))
      const saved = Option.getOrNull(yield* input.secret.read)
      const readNote = yield* Ref.make<string | null>(null)
      const writeNote = yield* Ref.make<string | null>(null)
      const writesHeld = yield* Ref.make(false)
      const keptKey =
        saved !== null && holdsMachineKey(saved)
          ? null
          : yield* input.deviceIdentity.read.pipe(
              Effect.map(Option.getOrNull),
              Effect.flatMap((value) =>
                value === null || keptMachineKey(value)
                  ? Effect.succeed(value)
                  : Ref.set(
                      readNote,
                      `This computer's kept Tailscale device identity at ${input.deviceIdentity.location} does not hold a Tailscale machine key, so Outer started without it and replaces it with this device's, ${NEW_DEVICE_RISK}.`,
                    ).pipe(Effect.as(null)),
              ),
              Effect.catch((failure) =>
                Ref.set(
                  readNote,
                  `${failure.message}. Outer started without it and left the file as it was, and reads it again when Tailscale next starts on this computer, ${NEW_DEVICE_RISK}.`,
                ).pipe(
                  Effect.andThen(Ref.set(writesHeld, true)),
                  Effect.as(null),
                ),
              ),
            )
      const keptIdentity = yield* Ref.make(keptKey)
      const proxyToken = randomBytes(32).toString("base64url")
      const persisted = yield* Ref.make(0)
      const joinsWithKey = yield* Ref.make(false)
      const startFrom = (state: string | null, authKey: string | null) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(chosen)
          yield* helper.start({
            hostname: current.hostname,
            state,
            authKey,
            kept: yield* Ref.get(keptIdentity),
            admit: current.admit,
            front,
            proxyToken,
          })
          yield* Ref.set(joinsWithKey, authKey !== null)
        })
      yield* startFrom(
        saved,
        saved === null && input.credential !== undefined
          ? input.credential.reveal()
          : null,
      )
      const identityDue = yield* Ref.make(true)
      const writeIdentity = (held: string) =>
        input.deviceIdentity.write(held).pipe(
          Effect.andThen(Ref.set(keptIdentity, held)),
          Effect.andThen(Ref.set(identityDue, false)),
          Effect.andThen(Ref.set(writeNote, null)),
          Effect.catch((failure) =>
            Ref.set(identityDue, true).pipe(
              Effect.andThen(
                Ref.set(
                  writeNote,
                  `Outer could not keep this computer's Tailscale device identity apart from its data, so after a reset of Outer's data Tailscale may count this computer as a new device: ${failure.message}`,
                ),
              ),
            ),
          ),
        )
      const keepIdentity = (held: string) =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(writesHeld))) yield* writeIdentity(held)
        })
      const keep = (answer: TailnetHelperState) =>
        Effect.gen(function* () {
          yield* input.secret.write(answer.state)
          yield* Ref.set(persisted, answer.generation)
          const held = answer.kept ?? null
          if (
            held !== null &&
            ((yield* Ref.get(identityDue)) ||
              held !== (yield* Ref.get(keptIdentity)))
          )
            yield* keepIdentity(held)
        })
      const keepDueIdentity = helper.state.pipe(
        Effect.flatMap((answer) =>
          answer.kept === undefined || answer.kept === null
            ? Effect.void
            : keepIdentity(answer.kept),
        ),
        Effect.ignore,
      )
      const persist = (generation: number) =>
        Effect.gen(function* () {
          if (generation > (yield* Ref.get(persisted)))
            yield* keep(yield* helper.state)
          else if (yield* Ref.get(identityDue)) yield* keepDueIdentity
        })
      const signOut = Effect.gen(function* () {
        const answer = yield* helper.signOut
        yield* keep(answer)
        yield* startFrom(answer.state, null)
      })
      return {
        status: Effect.gen(function* () {
          const status = yield* helper.status
          if (status.backend === "Stopped")
            return yield* new NetworkOptionError({
              code: "helper",
              message:
                "Tailscale stopped this computer's device, so Outer starts it again.",
            })
          const unsaved = yield* persist(status.stateGeneration).pipe(
            Effect.as(null),
            Effect.catch((failure) => Effect.succeed(failure.message)),
          )
          const described = tailscaleStatus({
            status,
            hostname: (yield* Ref.get(chosen)).hostname,
            proxyToken,
            joinsWithKey: yield* Ref.get(joinsWithKey),
            now: yield* Clock.currentTimeMillis,
          })
          const saving =
            unsaved === null || described.state !== "ready"
              ? described
              : {
                  ...described,
                  notes: [
                    ...(described.notes ?? []),
                    `Outer could not save this computer's Tailscale device, so it may ask you to sign in again when it next starts: ${unsaved}`,
                  ],
                }
          return withNote(
            withNote(saving, yield* Ref.get(readNote)),
            yield* Ref.get(writeNote),
          )
        }),
        servePorts: (ports) =>
          helper.servePorts(ports).pipe(
            Effect.map((answer) =>
              answer.ports.map((served) => ({
                port: served.port,
                served: served.served,
                reason: served.reason ?? null,
              })),
            ),
          ),
        forwardPorts: (forwards) =>
          helper.forwards(forwards).pipe(
            Effect.map((answer) =>
              answer.forwards.map((forward) => ({
                host: forward.host,
                port: forward.port,
                listening: forward.listening,
                reason: forward.reason ?? null,
              })),
            ),
          ),
        act: (action) =>
          action === TAILSCALE_SIGN_OUT_ACTION
            ? signOut
            : Effect.fail(configuration(`Tailscale has no action ${action}.`)),
        applySettings: (settings) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(chosen)
            const next = chosenOf(input, settings)
            if (next.hostname !== current.hostname) return "reopen" as const
            if (next.admit !== current.admit) yield* helper.admit(next.admit)
            yield* Ref.set(chosen, next)
            return "applied" as const
          }),
        close: helper.state.pipe(
          Effect.flatMap((answer) =>
            Effect.gen(function* () {
              if (answer.generation > (yield* Ref.get(persisted)))
                yield* keep(answer)
            }),
          ),
          Effect.ignore,
        ),
      } satisfies NetworkOptionSession
    }),
}

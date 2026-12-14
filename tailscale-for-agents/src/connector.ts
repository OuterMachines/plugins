import { BlockList, isIP } from "node:net"
import { PrivateNetworkConfigurationSchema } from "@outer/gate/contracts/private-network"
import {
  PrivateNetworkError,
  type PrivateNetworkConnector,
} from "@outer/services/private-network"
import {
  Effect,
  FileSystem,
  Path,
  Redacted,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect"
import { localApi } from "#tailscale-agents/local-api"
import { dnsAddresses } from "#tailscale-agents/dns"
import { TAILNET_CONNECTOR_PROTOCOL_VERSION } from "@outer/scripted-tailnet-server"
import * as Crypto from "@outer/utils/crypto"
import * as NodeCrypto from "@outer/utils/node-crypto"
import * as BunServices from "@outer/utils/bun-services"

export const TailscaleAgentOptionsSchema = Schema.Struct({
  ...PrivateNetworkConfigurationSchema.fields,
  tags: Schema.Array(
    Schema.String.check(Schema.isPattern(/^tag:[a-zA-Z][a-zA-Z0-9-]*$/u)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  hostnamePrefix: Schema.String.check(
    Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u),
  ),
})

const PeerSchema = Schema.Struct({
  ID: Schema.String,
  TailscaleIPs: Schema.NullOr(Schema.Array(Schema.String)),
  PrimaryRoutes: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  Tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  Online: Schema.Boolean,
  Expired: Schema.optional(Schema.Boolean),
})

const StatusSchema = Schema.Struct({
  BackendState: Schema.String,
  TUN: Schema.Boolean,
  Self: Schema.NullOr(PeerSchema),
  Peer: Schema.NullOr(Schema.Record(Schema.String, PeerSchema)),
  ExitNodeStatus: Schema.optional(Schema.NullOr(Schema.JsonObject)),
})

const CapabilitiesSchema = Schema.Struct({
  protocol: Schema.Literal(TAILNET_CONNECTOR_PROTOCOL_VERSION),
  privateDial: Schema.Literal(true),
  statusWatch: Schema.optional(Schema.Boolean),
})
const DnsSchema = Schema.Struct({ Bytes: Schema.String })
const unavailable = () =>
  new PrivateNetworkError({
    code: "disconnected",
    message:
      "The tailnet is disconnected, awaiting approval, or its enrollment has expired.",
  })

export type TailscaleDaemon = (
  input: Parameters<PrivateNetworkConnector["open"]>[0],
) => Effect.Effect<string, PrivateNetworkError, Scope.Scope>

const startDaemon: TailscaleDaemon = (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: "/tmp",
      prefix: "outer-tailnet-",
    })
    yield* fs.chmod(directory, 0o700)
    const socket = path.join(directory, "connector.sock")
    yield* input.spawn(["--socket", socket, "--state-dir", directory])
    yield* localApi(socket)
      .json("/private-network/v1/capabilities", CapabilitiesSchema)
      .pipe(
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }),
        Effect.timeout("10 seconds"),
      )
    return socket
  }).pipe(
    Effect.provide(BunServices.layer),
    Effect.mapError(
      () =>
        new PrivateNetworkError({
          code: "transport",
          message: "The private Tailscale helper could not start.",
        }),
    ),
  )

const reservedDialRanges = (() => {
  const blocked = new BlockList()
  blocked.addSubnet("0.0.0.0", 8, "ipv4")
  blocked.addSubnet("127.0.0.0", 8, "ipv4")
  blocked.addSubnet("169.254.0.0", 16, "ipv4")
  blocked.addSubnet("224.0.0.0", 4, "ipv4")
  blocked.addSubnet("240.0.0.0", 4, "ipv4")
  blocked.addAddress("::", "ipv6")
  blocked.addAddress("::1", "ipv6")
  blocked.addSubnet("fe80::", 10, "ipv6")
  blocked.addSubnet("ff00::", 8, "ipv6")
  blocked.addSubnet("::ffff:0:0", 96, "ipv6")
  return blocked
})()

const isReservedAddress = (address: string, family: 4 | 6): boolean => {
  if (address.includes("%")) return true
  return reservedDialRanges.check(address, family === 6 ? "ipv6" : "ipv4")
}

const routedAddress = (status: typeof StatusSchema.Type, address: string) =>
  Effect.try({
    try: () => {
      const family = isIP(address)
      if (family !== 4 && family !== 6) return false
      if (isReservedAddress(address, family)) return false
      const routes = new BlockList()
      for (const peer of Object.values(status.Peer ?? {})) {
        if (peer.Expired) continue
        for (const ip of peer.TailscaleIPs ?? [])
          routes.addAddress(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")
        for (const prefix of peer.PrimaryRoutes ?? []) {
          const [network, bits] = prefix.split("/")
          if (network === undefined || bits === undefined || Number(bits) === 0)
            continue
          routes.addSubnet(
            network,
            Number(bits),
            isIP(network) === 6 ? "ipv6" : "ipv4",
          )
        }
      }
      return routes.check(address, family === 6 ? "ipv6" : "ipv4")
    },
    catch: () =>
      new PrivateNetworkError({
        code: "destination",
        message: "The tailnet returned invalid routes.",
      }),
  })

export const tailscaleConnectorWithDaemon = (
  daemon: TailscaleDaemon,
): PrivateNetworkConnector => ({
  open: (input) =>
    Effect.gen(function* () {
      const options = yield* Schema.decodeUnknownEffect(
        TailscaleAgentOptionsSchema,
        { onExcessProperty: "error" },
      )(input.options).pipe(
        Effect.mapError(
          () =>
            new PrivateNetworkError({
              code: "configuration",
              message:
                "Set a hostname prefix, tags, Space token reference, and allowed destinations for this connection.",
            }),
        ),
      )
      const credential = Redacted.make(input.credential.reveal())
      if (!/^tskey-auth-[A-Za-z0-9_-]+$/u.test(Redacted.value(credential)))
        return yield* Effect.fail(
          new PrivateNetworkError({
            code: "credential",
            message: "Use a tagged Tailscale auth key saved as a Space token.",
          }),
        )
      const socket = yield* daemon(input)
      const api = localApi(socket)
      const capabilities = yield* api.json(
        "/private-network/v1/capabilities",
        CapabilitiesSchema,
      )
      let closed = false
      const close = Effect.gen(function* () {
        if (closed) return
        closed = true
        yield* api.request("POST", "/localapi/v0/logout").pipe(Effect.asVoid)
      })
      yield* Effect.addFinalizer(() =>
        close.pipe(Effect.catch(() => Effect.void)),
      )
      const crypto = yield* Crypto.Crypto.pipe(Effect.provide(NodeCrypto.layer))
      const identifier = yield* crypto.randomUUIDv4.pipe(Effect.orDie)
      const hostname = `${options.hostnamePrefix}-${identifier.replaceAll("-", "").slice(0, 16)}`
      yield* api.request(
        "POST",
        "/localapi/v0/start",
        JSON.stringify({
          AuthKey: Redacted.value(credential),
          UpdatePrefs: {
            Hostname: hostname,
            WantRunning: true,
            ShieldsUp: true,
            CorpDNS: false,
            RouteAll: true,
            AdvertiseTags: options.tags,
            AdvertiseRoutes: [],
            RunSSH: false,
          },
        }),
      )
      const usable = (status: typeof StatusSchema.Type) =>
        !closed &&
        status.BackendState === "Running" &&
        !status.TUN &&
        status.Self !== null &&
        status.Self.Expired !== true &&
        status.Self.Online &&
        status.ExitNodeStatus == null &&
        options.tags.every((tag) => status.Self?.Tags?.includes(tag))
      const read = api
        .json("/localapi/v0/status", StatusSchema)
        .pipe(
          Effect.flatMap((status) =>
            usable(status)
              ? Effect.succeed(status)
              : Effect.fail(unavailable()),
          ),
        )
      const statusOf = (status: typeof StatusSchema.Type) => ({
        state: usable(status)
          ? ("connected" as const)
          : ("disconnected" as const),
        identity: status.Self?.ID ?? "",
      })
      yield* read.pipe(
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
        Effect.timeout("15 seconds"),
        Effect.mapError(unavailable),
      )
      return {
        close,
        status: read.pipe(
          Effect.map((status) => ({
            state: "connected" as const,
            identity: status.Self?.ID ?? "",
          })),
        ),
        changes: (capabilities.statusWatch === true
          ? api.lines("/private-network/v1/watch-status", StatusSchema)
          : Stream.fromEffectSchedule(
              api.json("/localapi/v0/status", StatusSchema),
              Schedule.spaced("1 second"),
            )
        ).pipe(
          Stream.map(statusOf),
          Stream.changesWith(
            (previous, next) =>
              previous.state === next.state &&
              previous.identity === next.identity,
          ),
        ),
        dial: (hostname, port) =>
          Effect.gen(function* () {
            const status = yield* read
            const addresses =
              isIP(hostname) !== 0
                ? [hostname]
                : (yield* Effect.all(
                    ["A", "AAAA"].map((type) =>
                      api
                        .json(
                          `/localapi/v0/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
                          DnsSchema,
                        )
                        .pipe(
                          Effect.flatMap((response) =>
                            dnsAddresses(response.Bytes, hostname),
                          ),
                        ),
                    ),
                    { concurrency: 2 },
                  )).flat()
            const first = addresses[0]
            if (
              first === undefined ||
              (yield* Effect.forEach(addresses, (address) =>
                routedAddress(status, address),
              )).some((routed) => !routed)
            )
              return yield* Effect.fail(
                new PrivateNetworkError({
                  code: "destination",
                  message:
                    "Private DNS returned a destination outside this tailnet's active routes.",
                }),
              )
            const alternate = addresses.find(
              (address) => isIP(address) !== isIP(first),
            )
            const candidates = [
              ...new Set([first, alternate ?? first, ...addresses]),
            ].slice(0, 4)
            return yield* Effect.firstSuccessOf(
              candidates.map((address) =>
                api.dial(address, port).pipe(
                  Effect.timeoutOrElse({
                    duration: Math.floor(10_000 / candidates.length),
                    orElse: () =>
                      Effect.fail(
                        new PrivateNetworkError({
                          code: "transport",
                          message: "The private connection timed out.",
                        }),
                      ),
                  }),
                ),
              ),
            )
          }),
      }
    }),
})

export const privateNetworkConnector = tailscaleConnectorWithDaemon(startDaemon)

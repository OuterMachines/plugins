import {
  NetworkOptionError,
  type NetworkOption,
  type NetworkOptionOpen,
  type NetworkOptionStatus,
} from "@outer/services/network-option"
import { Effect, Option, Ref, Schema } from "effect"
import {
  addressLabel,
  type InterfaceAddress,
  interfaceAddresses,
  isLoopbackHost,
  isWildcardHost,
} from "#network/interfaces"

type Ports = {
  readonly plain: number
  readonly encrypted: number | null
}

type Published = {
  readonly url: string
  readonly encrypted: boolean
}

const PortSettingSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
)
const settingPort = (value: Schema.Json | undefined) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(PortSettingSchema)(value))

function chosenPorts(
  input: NetworkOptionOpen,
  settings: Schema.JsonObject,
): Ports {
  return {
    plain: settingPort(settings.port) ?? input.gateway.mainPort,
    encrypted: settingPort(settings.tlsPort) ?? input.gateway.tlsPort,
  }
}

function publishedOrigins(
  settings: Schema.JsonObject,
): ReadonlyArray<Published> {
  const text = Option.getOrElse(
    Schema.decodeUnknownOption(Schema.String)(settings.advertise),
    () => "",
  )
  return text
    .split(/[\s,]+/u)
    .filter((entry) => entry !== "" && URL.canParse(entry))
    .map((entry) => new URL(entry))
    .filter((url) => url.protocol === "http:" || url.protocol === "https:")
    .map((url) => ({ url: url.origin, encrypted: url.protocol === "https:" }))
}

function origin(address: string, port: number) {
  return `http://${address}:${port}`
}

function encryptedOrigin(address: string, port: number) {
  return `https://${address}:${port}`
}

function listenedStatus(
  found: ReadonlyArray<InterfaceAddress>,
  ports: Ports,
  published: ReadonlyArray<Published>,
): NetworkOptionStatus {
  const encrypted = ports.encrypted
  const advertised = published.length === 0 ? {} : { advertised: false }
  return {
    state: "ready",
    listen: found.flatMap((entry) => [
      { hostname: entry.address, port: ports.plain, tls: false },
      ...(encrypted === null
        ? []
        : [{ hostname: entry.address, port: encrypted, tls: true }]),
    ]),
    addresses: [
      ...found
        .flatMap((entry) => [
          {
            url: origin(entry.address, ports.plain),
            label: addressLabel(entry),
            trust: "none" as const,
            routeKind: entry.routeKind,
            ...advertised,
          },
          ...(encrypted === null
            ? []
            : [
                {
                  url: encryptedOrigin(entry.address, encrypted),
                  label: `${addressLabel(entry)}, encrypted`,
                  trust: "pinned-certificate" as const,
                  routeKind: entry.routeKind,
                  ...advertised,
                },
              ]),
        ])
        .filter(
          (entry) => !published.some((listed) => listed.url === entry.url),
        ),
      ...published
        .filter((entry) => encrypted !== null || !entry.encrypted)
        .map((entry) => ({
          url: entry.url,
          label: `Published ${entry.url}`,
          trust: entry.encrypted
            ? ("pinned-certificate" as const)
            : ("none" as const),
          routeKind: "public" as const,
          advertised: true,
        })),
    ],
    dial: { kind: "direct" },
  }
}

function validatePorts(ports: Ports) {
  return ports.encrypted !== null && ports.plain === ports.encrypted
    ? Effect.fail(
        new NetworkOptionError({
          code: "configuration",
          message: `Network plain port (${ports.plain}) and TLS port (${ports.encrypted}) must be different.`,
        }),
      )
    : Effect.void
}

function statusOf(
  input: NetworkOptionOpen,
  ports: Ports,
  settings: Schema.JsonObject,
): NetworkOptionStatus {
  const found = interfaceAddresses()
  const main = input.gateway.mainHost
  if (isLoopbackHost(main))
    return listenedStatus(found, ports, publishedOrigins(settings))
  if (isWildcardHost(main)) {
    const published = publishedOrigins(settings)
    const encrypted = input.gateway.tlsPort
    const advertised = published.length === 0 ? {} : { advertised: false }
    return {
      state: "ready",
      listen: [],
      addresses: [
        ...found
          .flatMap((entry) => [
            {
              url: origin(entry.address, input.gateway.mainPort),
              label: addressLabel(entry),
              trust: "none" as const,
              routeKind: entry.routeKind,
              ...advertised,
            },
            ...(encrypted === null
              ? []
              : [
                  {
                    url: encryptedOrigin(entry.address, encrypted),
                    label: `${addressLabel(entry)}, encrypted`,
                    trust: "pinned-certificate" as const,
                    routeKind: entry.routeKind,
                    ...advertised,
                  },
                ]),
          ])
          .filter(
            (entry) => !published.some((listed) => listed.url === entry.url),
          ),
        ...published
          .filter((entry) => encrypted !== null || !entry.encrypted)
          .map((entry) => ({
            url: entry.url,
            label: `Published ${entry.url}`,
            trust: entry.encrypted
              ? ("pinned-certificate" as const)
              : ("none" as const),
            routeKind: "public" as const,
            advertised: true,
          })),
      ],
      dial: { kind: "direct" },
      notes: [
        "Outer already listens at every address of this computer, so Network opens no listeners of its own.",
      ],
    }
  }
  return {
    state: "ready",
    listen: [],
    addresses: [],
    dial: { kind: "direct" },
    notes: [
      `Outer already listens at ${main}, so Network opens no listeners of its own.`,
    ],
  }
}

function samePorts(left: Ports, right: Ports) {
  return left.plain === right.plain && left.encrypted === right.encrypted
}

export const networkOption: NetworkOption = {
  open: (input) =>
    Effect.gen(function* () {
      const ports = chosenPorts(input, input.settings)
      yield* validatePorts(ports)
      const settings = yield* Ref.make(input.settings)
      return {
        status: Ref.get(settings).pipe(
          Effect.map((current) => statusOf(input, ports, current)),
        ),
        act: (action) =>
          Effect.fail(
            new NetworkOptionError({
              code: "configuration",
              message: `Network has no action ${action}.`,
            }),
          ),
        applySettings: (next) => {
          const nextPorts = chosenPorts(input, next)
          return validatePorts(nextPorts).pipe(
            Effect.andThen(
              samePorts(ports, nextPorts)
                ? Ref.set(settings, next).pipe(Effect.as("applied" as const))
                : Effect.succeed("reopen" as const),
            ),
          )
        },
        close: Effect.void,
      }
    }),
}

import http from "node:http"
import { NetworkOptionError } from "@outer/services/network-option"
import { Duration, Effect, Option, Schema } from "effect"

const TAILNET_HELPER_PROTOCOL = "outer-tailnet.v1"

export const TailnetAdmitSchema = Schema.Literals(["same-user", "tailnet"])
export type TailnetAdmit = typeof TailnetAdmitSchema.Type

const TailnetHelperStatusSchema = Schema.Struct({
  protocol: Schema.Literal(TAILNET_HELPER_PROTOCOL),
  backend: Schema.String,
  authUrl: Schema.NullOr(Schema.String),
  dnsName: Schema.NullOr(Schema.String),
  addresses: Schema.NullOr(Schema.Array(Schema.String)),
  certDomains: Schema.NullOr(Schema.Array(Schema.String)),
  magicDNS: Schema.Boolean,
  certificateReady: Schema.Boolean,
  certificateError: Schema.NullOr(Schema.String),
  keyExpiry: Schema.NullOr(Schema.String),
  tagged: Schema.Boolean,
  loginName: Schema.NullOr(Schema.String),
  serving: Schema.Boolean,
  stateGeneration: Schema.Number,
  proxyPort: Schema.NullOr(Schema.Number),
  peers: Schema.Array(
    Schema.Struct({
      dnsName: Schema.String,
      path: Schema.Literals(["direct", "relayed"]),
    }),
  ),
})
export type TailnetHelperStatus = typeof TailnetHelperStatusSchema.Type

const TailnetServedPortsSchema = Schema.Struct({
  ports: Schema.Array(
    Schema.Struct({
      port: Schema.Int,
      served: Schema.Boolean,
      reason: Schema.optional(Schema.String),
    }),
  ),
})

const TailnetForwardsSchema = Schema.Struct({
  forwards: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      port: Schema.Int,
      listening: Schema.Boolean,
      reason: Schema.optional(Schema.String),
    }),
  ),
})

type TailnetForward = {
  readonly host: string
  readonly port: number
  readonly target: number
}

type TailnetServedPort = {
  readonly port: number
  readonly tls: boolean
  readonly target: number
}

const TailnetHelperStateSchema = Schema.Struct({
  generation: Schema.Number,
  state: Schema.String,
  kept: Schema.optional(Schema.NullOr(Schema.String)),
})
export type TailnetHelperState = typeof TailnetHelperStateSchema.Type

type TailnetHelperStart = {
  readonly hostname: string
  readonly state: string | null
  readonly authKey: string | null
  readonly kept: string | null
  readonly admit: TailnetAdmit
  readonly front: { readonly socket: string; readonly token: string } | null
  readonly proxyToken: string
}

const HelperRefusalSchema = Schema.Struct({ error: Schema.String })
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(HelperRefusalSchema),
)

const REQUEST_DEADLINE = Duration.seconds(8)
const SIGN_OUT_DEADLINE = Duration.seconds(25)

const helperError = (message: string) =>
  new NetworkOptionError({ code: "helper", message })

type HelperRequest = {
  readonly method: "GET" | "POST"
  readonly path: string
  readonly body?: unknown
}

const ANSWER_LIMIT = 1_048_576

export function tailnetHelper(socket: string) {
  const send = (request: HelperRequest, deadline: Duration.Input) =>
    Effect.callback<
      { readonly status: number; readonly text: string },
      NetworkOptionError
    >((resume) => {
      const body =
        request.body === undefined ? undefined : JSON.stringify(request.body)
      const outgoing = http.request({
        socketPath: socket,
        method: request.method,
        path: request.path,
        headers: {
          host: "outer-tailnet",
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(body)),
              }),
        },
        agent: false,
      })
      outgoing.once("error", (cause) =>
        resume(
          Effect.fail(
            helperError(
              `Tailscale's helper could not be reached: ${cause.message}`,
            ),
          ),
        ),
      )
      outgoing.once("response", (response) => {
        const chunks: Array<Buffer> = []
        let bytes = 0
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength
          if (bytes > ANSWER_LIMIT) {
            response.destroy()
            resume(
              Effect.fail(
                helperError(
                  "Tailscale's helper answered more than Outer reads.",
                ),
              ),
            )
          } else chunks.push(chunk)
        })
        response.once("error", () =>
          resume(
            Effect.fail(
              helperError("Tailscale's helper broke off its answer."),
            ),
          ),
        )
        response.once("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode ?? 500,
              text: Buffer.concat(chunks).toString("utf8"),
            }),
          ),
        )
      })
      outgoing.end(body)
      return Effect.sync(() => outgoing.destroy())
    }).pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(
            helperError(
              `Tailscale's helper did not answer ${request.method} ${request.path} in time.`,
            ),
          ),
      }),
      Effect.flatMap(({ status, text }) =>
        status < 300
          ? Effect.succeed(text)
          : Effect.fail(
              helperError(
                Option.match(decodeRefusal(text), {
                  onNone: () =>
                    `Tailscale's helper answered ${status} to ${request.method} ${request.path}.`,
                  onSome: (refusal) => `Tailscale's helper: ${refusal.error}`,
                }),
              ),
            ),
      ),
    )
  const read = <A>(
    schema: Schema.Codec<A, unknown>,
    request: HelperRequest,
    deadline: Duration.Input = REQUEST_DEADLINE,
  ) =>
    send(request, deadline).pipe(
      Effect.flatMap((text) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError(() =>
            helperError(
              `Tailscale's helper answered ${request.method} ${request.path} in a form Outer cannot read.`,
            ),
          ),
        ),
      ),
    )
  return {
    status: read(TailnetHelperStatusSchema, {
      method: "GET",
      path: "/v1/status",
    }),
    state: read(TailnetHelperStateSchema, { method: "GET", path: "/v1/state" }),
    start: (input: TailnetHelperStart) =>
      send(
        { method: "POST", path: "/v1/start", body: input },
        REQUEST_DEADLINE,
      ).pipe(Effect.asVoid),
    admit: (admit: TailnetAdmit) =>
      send(
        { method: "POST", path: "/v1/settings", body: { admit } },
        REQUEST_DEADLINE,
      ).pipe(Effect.asVoid),
    signOut: read(
      TailnetHelperStateSchema,
      { method: "POST", path: "/v1/logout" },
      SIGN_OUT_DEADLINE,
    ),
    servePorts: (ports: ReadonlyArray<TailnetServedPort>) =>
      read(TailnetServedPortsSchema, {
        method: "POST",
        path: "/v1/ports",
        body: { ports },
      }),
    forwards: (forwards: ReadonlyArray<TailnetForward>) =>
      read(TailnetForwardsSchema, {
        method: "POST",
        path: "/v1/forwards",
        body: { forwards },
      }),
  }
}

export type TailnetHelper = ReturnType<typeof tailnetHelper>

import {
  PasswordEntrySchema,
  PasswordHolderSchema,
  type PasswordEntry,
} from "@outer/gate/contracts/passwords"
import {
  Data,
  Deferred,
  Effect,
  Fiber,
  Option,
  Queue,
  Schema,
  Stdio,
  Stream,
} from "effect"
import {
  FillArgumentsSchema,
  ListArgumentsSchema,
  passwordTools,
  RequestArgumentsSchema,
  SaveArgumentsSchema,
  UseArgumentsSchema,
} from "#passwords/tools"

const HOST_METHODS = {
  list: "outer/passwords/list",
  save: "outer/passwords/save",
  fill: "outer/passwords/fill",
  use: "outer/passwords/use",
  request: "outer/passwords/request",
} as const

const CALL_META_KEY = "outer/call"

class HostRefused extends Data.TaggedError("HostRefused")<{
  readonly code: string
  readonly message: string
}> {}

class ToolRefused extends Data.TaggedError("ToolRefused")<{
  readonly code: string
  readonly message: string
}> {}

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number])
type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>

const MessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.Json),
  error: Schema.optional(
    Schema.Struct({
      message: Schema.String,
      data: Schema.optional(
        Schema.Struct({ code: Schema.optional(Schema.String) }),
      ),
    }),
  ),
})
type Message = Schema.Schema.Type<typeof MessageSchema>

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MessageSchema),
)

const ListResultSchema = Schema.Struct({
  entries: Schema.Array(PasswordEntrySchema),
})
const RequestResultSchema = Schema.Struct({
  requestId: Schema.String,
  holders: Schema.Array(PasswordHolderSchema),
})
const SaveResultSchema = Schema.Struct({
  saved: PasswordEntrySchema,
  asked: Schema.NullOr(RequestResultSchema),
})
const FillResultSchema = Schema.Struct({
  site: Schema.String,
  place: Schema.String,
  tools: Schema.Array(Schema.String),
  filled: Schema.Array(Schema.String),
  answers: Schema.Array(Schema.Json),
})
const UseResultSchema = Schema.Struct({
  entry: PasswordEntrySchema,
  place: Schema.String,
  swapped: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Number),
  cutOff: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
})
const AnswerTextSchema = Schema.Struct({
  content: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
      }),
    ),
  ),
  isError: Schema.optional(Schema.Boolean),
})

const answerText = (answer: Schema.Schema.Type<typeof Schema.Json>) =>
  Option.match(Schema.decodeUnknownOption(AnswerTextSchema)(answer), {
    onNone: () => "",
    onSome: (decoded) =>
      (decoded.content ?? [])
        .flatMap((item) => (item.text === undefined ? [] : [item.text]))
        .join("\n"),
  })

const CallToolParamsSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.JsonObject),
  _meta: Schema.optional(Schema.JsonObject),
})

type JsonObject = Schema.Schema.Type<typeof Schema.JsonObject>

type ToolResult = {
  readonly content: ReadonlyArray<{
    readonly type: "text"
    readonly text: string
  }>
  readonly isError?: boolean
  readonly structuredContent?:
    | {
        readonly status: "refused"
        readonly refusal: { readonly code: string; readonly message: string }
      }
    | { readonly status: "filled"; readonly fields: ReadonlyArray<string> }
}

const text = (value: string): ToolResult => ({
  content: [{ type: "text", text: value }],
})

const refusal = (code: string, message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
  structuredContent: { status: "refused", refusal: { code, message } },
})

const describeScope = (entry: PasswordEntry) =>
  [
    entry.paths === undefined ? "" : `, paths ${entry.paths.join(" ")}`,
    entry.methods === undefined ? "" : `, methods ${entry.methods.join(" ")}`,
  ].join("")

const describeHolder = (entry: PasswordEntry) =>
  entry.holder === "space"
    ? "this Space"
    : entry.holder === "keychain"
      ? "your keychain"
      : `${entry.sourceDisplayName ?? entry.sourceId ?? "external vault"}${entry.sourceVault === undefined ? "" : ` (${entry.sourceVault})`}`

const describeEntry = (entry: PasswordEntry) =>
  `${entry.site} — ${entry.name === undefined ? entry.username : `named ${entry.name}`} (${entry.kind}, ${describeHolder(entry)}${entry.requireApproval === true ? ", asks before use" : ""}${describeScope(entry)})`

const describeFields = (entry: PasswordEntry) =>
  entry.name === undefined
    ? `${describeEntry(entry)}, fields ${["username", "password", ...(entry.fields ?? [])].join(", ")}`
    : describeEntry(entry)

export function runPasswordsServer() {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const output = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(output).pipe(
      Stream.map((line) => `${line}\n`),
      Stream.run(stdio.stdout()),
      Effect.forkScoped,
    )
    const send = (message: JsonObject) =>
      Queue.offer(output, JSON.stringify({ jsonrpc: "2.0", ...message }))
    const pending = new Map<string, Deferred.Deferred<Message>>()
    const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
    let nextHostRequest = 0

    const host = <A, I>(
      callId: string,
      method: string,
      params: JsonObject,
      schema: Schema.Codec<A, I>,
    ) =>
      Effect.gen(function* () {
        nextHostRequest += 1
        const id = `outer-passwords-host-${nextHostRequest}`
        const reply = yield* Deferred.make<Message>()
        pending.set(id, reply)
        yield* send({ id, method, params: { ...params, callId } })
        const answered = yield* Deferred.await(reply).pipe(
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        if (answered.error !== undefined)
          return yield* new HostRefused({
            code: answered.error.data?.code ?? "unavailable",
            message: answered.error.message,
          })
        return yield* Schema.decodeUnknownEffect(schema)(answered.result).pipe(
          Effect.mapError(
            () =>
              new HostRefused({
                code: "unavailable",
                message: "The vault's answer could not be read.",
              }),
          ),
        )
      })

    const decodeArguments = <A, I>(
      schema: Schema.Codec<A, I>,
      value: JsonObject,
    ) =>
      Schema.decodeUnknownEffect(schema)(value, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(
          () =>
            new ToolRefused({
              code: "invalid_request",
              message: "The tool's arguments are not valid.",
            }),
        ),
      )

    const callTool = (
      name: string,
      args: JsonObject,
      callId: string,
    ): Effect.Effect<ToolResult, HostRefused | ToolRefused> =>
      Effect.gen(function* () {
        switch (name) {
          case "list_passwords": {
            yield* decodeArguments(ListArgumentsSchema, args)
            const listed = yield* host(
              callId,
              HOST_METHODS.list,
              {},
              ListResultSchema,
            )
            return text(
              listed.entries.length === 0
                ? "No passwords are saved where this Task can reach them."
                : listed.entries.map(describeFields).join("\n"),
            )
          }
          case "save_password": {
            const input = yield* decodeArguments(SaveArgumentsSchema, args)
            const saved = yield* host(
              callId,
              HOST_METHODS.save,
              input,
              SaveResultSchema,
            )
            return text(
              saved.asked === null
                ? `Made and saved a new strong password for ${describeEntry(saved.saved)}. Use fill_login to type it.`
                : `Made and saved a new strong password for ${describeEntry(saved.saved)}. Use fill_login to type it. Asked the person to type its ${input.fields?.join(", ") ?? ""}; this Task waits for the answer and learns only that they were saved (request ${saved.asked.requestId}).`,
            )
          }
          case "request_password": {
            const input = yield* decodeArguments(RequestArgumentsSchema, args)
            const asked = yield* host(
              callId,
              HOST_METHODS.request,
              input,
              RequestResultSchema,
            )
            return text(
              `Asked the person to save a password for ${input.site}. This Task waits for the answer and learns only that it was saved (request ${asked.requestId}).`,
            )
          }
          case "use_password": {
            const input = yield* decodeArguments(UseArgumentsSchema, args)
            const ran = yield* host(
              callId,
              HOST_METHODS.use,
              input,
              UseResultSchema,
            )
            const how =
              ran.entry.kind === "aws_sigv4"
                ? ran.swapped
                  ? `with AWS SigV4 placeholders in AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, which Outer's outbound connection re-signs with the saved AWS credential for ${describeEntry(ran.entry)} on requests to ${ran.entry.site} and its subdomains only${ran.entry.paths === undefined && ran.entry.methods === undefined ? "" : ", on the paths and methods it was saved for"}`
                  : `with the saved AWS SigV4 credential for ${describeEntry(ran.entry)} in AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY`
                : ran.swapped
                  ? `with a placeholder in ${input.environment_variable ?? "the environment"}, which Outer's outbound connection swaps for the saved password for ${describeEntry(ran.entry)} in request headers to ${ran.entry.site} and its subdomains only${ran.entry.paths === undefined && ran.entry.methods === undefined ? "" : ", on the paths and methods it was saved for"}`
                  : `with the saved password for ${describeEntry(ran.entry)} in ${input.environment_variable ?? "the environment"}`
            const ended = ran.cutOff
              ? "It was cut off before it finished."
              : `Exit code ${ran.exitCode === null ? "unknown" : String(ran.exitCode)}.`
            return {
              content: [
                {
                  type: "text",
                  text: [
                    `Ran the command in ${ran.place} ${how}. ${ended}`,
                    ran.stdout.length > 0 ? `stdout:\n${ran.stdout}` : "",
                    ran.stderr.length > 0 ? `stderr:\n${ran.stderr}` : "",
                  ]
                    .filter((part) => part.length > 0)
                    .join("\n"),
                },
              ],
              isError: ran.cutOff || ran.exitCode !== 0,
            }
          }
          case "fill_login": {
            const input = yield* decodeArguments(FillArgumentsSchema, args)
            const filled = yield* host(
              callId,
              HOST_METHODS.fill,
              input,
              FillResultSchema,
            )
            const answered = filled.answers
              .map(answerText)
              .filter((answer) => answer.length > 0)
            return {
              content: [
                {
                  type: "text",
                  text: [
                    `Typed ${filled.filled.join(", ")} of the saved login for ${filled.site} with ${filled.tools.join(", ")} in ${filled.place}.`,
                    ...(answered.length === 0
                      ? []
                      : [`It answered:\n${answered.join("\n")}`]),
                  ].join("\n"),
                },
              ],
              structuredContent: { status: "filled", fields: filled.filled },
            }
          }
          default:
            return yield* new ToolRefused({
              code: "invalid_request",
              message: `This server has no tool named ${name}.`,
            })
        }
      })

    const answerCall = (id: JsonRpcId, params: unknown) =>
      Effect.gen(function* () {
        const call = Schema.decodeUnknownOption(CallToolParamsSchema)(params)
        if (Option.isNone(call))
          return yield* send({
            id,
            error: { code: -32602, message: "Invalid tool call." },
          })
        const callId = call.value._meta?.[CALL_META_KEY]
        const result =
          typeof callId !== "string" || callId.length === 0
            ? refusal(
                "invalid_request",
                "Saved passwords are reachable only from a Task's tool call.",
              )
            : yield* callTool(
                call.value.name,
                call.value.arguments ?? {},
                callId,
              ).pipe(
                Effect.catch((cause) =>
                  Effect.succeed(
                    cause instanceof HostRefused || cause instanceof ToolRefused
                      ? refusal(cause.code, cause.message)
                      : refusal(
                          "unavailable",
                          "The password tool could not finish.",
                        ),
                  ),
                ),
              )
        return yield* send({ id, result })
      })

    const handleLine = (line: string) =>
      Effect.gen(function* () {
        const decoded = decodeMessage(line)
        if (Option.isNone(decoded)) return yield* Effect.void
        const message = decoded.value
        if (message.method === undefined) {
          if (message.id === undefined) return yield* Effect.void
          const waiting = pending.get(String(message.id))
          if (waiting !== undefined) yield* Deferred.succeed(waiting, message)
          return yield* Effect.void
        }
        if (message.method === "notifications/cancelled") {
          const requestId = Schema.decodeUnknownOption(JsonRpcIdSchema)(
            message.params?.requestId,
          )
          const fiber = Option.isSome(requestId)
            ? running.get(String(requestId.value))
            : undefined
          if (fiber !== undefined) yield* Fiber.interrupt(fiber)
          return yield* Effect.void
        }
        if (message.id === undefined) return yield* Effect.void
        const id = message.id
        switch (message.method) {
          case "initialize":
            return yield* send({
              id,
              result: {
                protocolVersion:
                  typeof message.params?.protocolVersion === "string"
                    ? message.params.protocolVersion
                    : "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "outer-passwords", version: "0.10.0" },
              },
            })
          case "ping":
            return yield* send({ id, result: {} })
          case "tools/list":
            return yield* send({ id, result: { tools: passwordTools } })
          case "tools/call": {
            const key = String(id)
            const fiber = yield* answerCall(id, message.params).pipe(
              Effect.ensuring(Effect.sync(() => running.delete(key))),
              Effect.forkScoped,
            )
            running.set(key, fiber)
            return yield* Effect.void
          }
          default:
            return yield* send({
              id,
              error: { code: -32601, message: "Method not found" },
            })
        }
      })

    yield* stdio.stdin.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.runForEach(handleLine),
      Effect.ignore,
    )
  })
}

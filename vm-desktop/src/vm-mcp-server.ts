import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { BunRuntime } from "@effect/platform-bun"
import { Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from "effect"
import {
  VM_DESKTOP_APPLY_THEME,
  VM_DESKTOP_RECORD_EGRESS,
} from "#vm-desktop/guest"
import * as BunServices from "@outer/utils/bun-services"

const RequestSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    method: Schema.optional(Schema.String),
    params: Schema.optional(
      Schema.Struct({
        _meta: Schema.optional(
          Schema.Struct({
            "outer/egress": Schema.optional(
              Schema.Struct({
                proxy: Schema.String,
                authorityFile: Schema.optional(Schema.String),
                authority: Schema.optional(Schema.String),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
)
type Request = typeof RequestSchema.Type

const applyTheme = Effect.scoped(
  Effect.gen(function* () {
    const environmentProjection = yield* makeExplicitProcessEnvironment({
      purpose: "the VM desktop's theme",
      environment: process.env,
    })
    const theme = yield* spawnProjectedCommand(
      makeProjectedCommand(VM_DESKTOP_APPLY_THEME, [], {
        environmentProjection,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    yield* theme.exitCode
  }),
).pipe(Effect.ignore)

type SessionEgress = NonNullable<
  NonNullable<NonNullable<Request["params"]>["_meta"]>["outer/egress"]
>

const authorityFileOf = (egress: SessionEgress) =>
  Effect.gen(function* () {
    if (egress.authority === undefined || egress.authority.length === 0)
      return egress.authorityFile
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "outer-vm-desktop-egress-",
    })
    yield* fs.chmod(directory, 0o755)
    const file = path.join(directory, "authority.pem")
    yield* fs.writeFileString(file, egress.authority, { mode: 0o644 })
    return file
  })

const recordSessionEgress = (request: Request) => {
  const egress = request.params?._meta?.["outer/egress"]
  if (request.method !== "tools/list" || egress === undefined)
    return Effect.void
  return Effect.scoped(
    Effect.gen(function* () {
      const authorityFile = yield* authorityFileOf(egress)
      const environmentProjection = yield* makeExplicitProcessEnvironment({
        purpose: "the VM desktop's egress record",
        environment: {
          ...process.env,
          https_proxy: egress.proxy,
          ...(authorityFile === undefined
            ? {}
            : { NODE_EXTRA_CA_CERTS: authorityFile }),
        },
      })
      const recorder = yield* spawnProjectedCommand(
        makeProjectedCommand(VM_DESKTOP_RECORD_EGRESS, [], {
          environmentProjection,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      yield* recorder.exitCode
    }),
  ).pipe(Effect.ignore)
}

const answerOf = (method: string | undefined) => {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "outer-vm-desktop", version: "0.10.0" },
        },
      }
    case "ping":
      return { result: {} }
    case "tools/list":
      return { result: { tools: [] } }
    default:
      return { error: { code: -32601, message: "Method not found" } }
  }
}

const program = Effect.gen(function* () {
  yield* applyTheme
  const stdio = yield* Stdio.Stdio
  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.map((line) => Schema.decodeUnknownOption(RequestSchema)(line)),
    Stream.filter(Option.isSome),
    Stream.map((request) => request.value),
    Stream.tap(recordSessionEgress),
    Stream.filter((request) => request.id !== undefined),
    Stream.map(
      (request) =>
        `${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answerOf(request.method) })}\n`,
    ),
    Stream.run(stdio.stdout()),
  )
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

BunRuntime.runMain(program)

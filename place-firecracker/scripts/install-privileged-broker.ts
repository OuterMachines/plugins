import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Schema, Stdio } from "effect"
import {
  FirecrackerBrokerInstallRequestSchema,
  installFirecrackerPrivilegedBroker,
} from "#firecracker/privileged-broker-install"
import { FirecrackerPrivilegedBrokerError } from "#firecracker/privileged-broker-protocol"
import * as BunServices from "@outer/utils/bun-services"

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  const requestPath = args[1]
  if (args.length !== 2 || args[0] !== "--request" || requestPath === undefined)
    return yield* Effect.fail(
      new FirecrackerPrivilegedBrokerError({
        code: "arguments",
        message:
          "Usage: install-privileged-broker --request <root-approved-installation.json>",
      }),
    )
  const fs = yield* FileSystem.FileSystem
  const request = yield* fs
    .readFileString(requestPath)
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(FirecrackerBrokerInstallRequestSchema),
          { onExcessProperty: "error" },
        ),
      ),
    )
  const result = yield* installFirecrackerPrivilegedBroker(request)
  return yield* Console.log(JSON.stringify(result))
})
BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))

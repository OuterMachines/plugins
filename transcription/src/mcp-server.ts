import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { runTranscriptionServer } from "#transcription/server"
import * as BunServices from "@outer/utils/bun-services"

BunRuntime.runMain(
  runTranscriptionServer().pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
  ),
)

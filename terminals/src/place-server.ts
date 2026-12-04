import { BunRuntime } from "@effect/platform-bun"
import { runDaemon } from "#terminals/daemon"
import { runRelay } from "#terminals/relay"
import { giveTerminal } from "#terminals/processes"
import { HostError } from "#terminals/protocol"
import { PLACE_SERVER_STATE_ENVIRONMENT } from "@outer/gate/contracts/place-server"
import * as BunServices from "@outer/utils/bun-services"
import { Effect } from "effect"

const daemonAt = process.argv.indexOf("--daemon")
const foregroundAt = process.argv.indexOf("--foreground")

const main =
  foregroundAt >= 0
    ? giveTerminal(Number(process.argv[foregroundAt + 1])).pipe(
        Effect.flatMap((given) =>
          given
            ? Effect.void
            : Effect.fail(
                new HostError({ message: "The terminal was not handed on." }),
              ),
        ),
      )
    : daemonAt >= 0
      ? runDaemon(process.argv[daemonAt + 1] ?? "")
      : runRelay(
          process.argv[1] ?? "",
          process.env[PLACE_SERVER_STATE_ENVIRONMENT] ?? "",
        )

BunRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(BunServices.layer)))

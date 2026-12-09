import { BunRuntime } from "@effect/platform-bun"
import { runDaemon } from "@outermachines/terminals/daemon"
import { runRelay } from "#outer-terminals/relay"
import { makeTerminalHost } from "#outer-terminals/server"
import { outerSpawner } from "#outer-terminals/spawn"
import { giveTerminal } from "@outermachines/terminals/processes"
import { HostError } from "@outermachines/terminals/protocol"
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
      ? runDaemon({
          stateFolder: process.argv[daemonAt + 1] ?? "",
          spawn: outerSpawner,
          refused:
            "This terminals host takes only the relays its Gateway starts.",
          host: makeTerminalHost,
        })
      : runRelay(
          process.argv[1] ?? "",
          process.env[PLACE_SERVER_STATE_ENVIRONMENT] ?? "",
        )

BunRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(BunServices.layer)))

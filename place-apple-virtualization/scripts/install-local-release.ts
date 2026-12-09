import { Effect } from "effect"
import { installAppleVirtualizationLocalRelease } from "#apple-virtualization/local-release-install"
import * as BunServices from "@outer/utils/bun-services"

const [releaseRoot, reportPath] = process.argv.slice(2)

const program =
  releaseRoot && reportPath
    ? installAppleVirtualizationLocalRelease({ releaseRoot, reportPath }).pipe(
        Effect.flatMap((installed) =>
          Effect.sync(() =>
            process.stdout.write(`${JSON.stringify(installed, null, 2)}\n`),
          ),
        ),
      )
    : Effect.fail(
        new Error(
          "usage: bun run install:local-release <built release directory> <runtime-pack-release.json>",
        ),
      )

Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))).catch(
  (error: Error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  },
)

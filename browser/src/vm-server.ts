import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import {
  captureProcessSpawner,
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Effect, FileSystem, Path } from "effect"
import { BrowserToolError } from "#browser/page"
import { runBrowserServer } from "#browser/server"
import { importPlaywright } from "#browser/playwright"
import { BROWSER_VM_CHROME, BROWSER_VM_PLAYWRIGHT } from "#browser/vm-setup"

const AUTHORITY_NAME = "Outer egress"

export const vmBrowserServer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const withSpawner = yield* captureProcessSpawner
  const home = path.join(
    process.env.TMPDIR ?? "/tmp",
    `outer-browser-${process.pid}`,
  )
  const nssDatabase = `sql:${path.join(home, ".pki", "nssdb")}`
  const trusted = new Set<string>()
  const certutil = (args: ReadonlyArray<string>) =>
    makeExplicitProcessEnvironment({
      purpose: "certutil",
      environment: process.env,
    })
      .pipe(
        Effect.flatMap((environmentProjection) =>
          withSpawner(
            Effect.scoped(
              spawnProjectedCommand(
                makeProjectedCommand("certutil", [...args], {
                  environmentProjection,
                }),
              ).pipe(Effect.flatMap((handle) => handle.exitCode)),
            ),
          ),
        ),
      )
      .pipe(
        Effect.flatMap((code) =>
          code === 0
            ? Effect.void
            : Effect.fail(new Error(`certutil ${args[0]} exited ${code}`)),
        ),
      )
  const prepareHome = fileSystem
    .makeDirectory(path.join(home, ".pki", "nssdb"), {
      recursive: true,
      mode: 0o700,
    })
    .pipe(
      Effect.andThen(
        fileSystem.exists(path.join(home, ".pki", "nssdb", "cert9.db")),
      ),
      Effect.flatMap((exists) =>
        exists
          ? Effect.void
          : certutil(["-N", "-d", nssDatabase, "--empty-password"]),
      ),
    )
  const environment = () =>
    Effect.runPromise(prepareHome.pipe(Effect.as({ HOME: home })))
  const trustOne = (authorityFile: string) =>
    Effect.gen(function* () {
      const authority = yield* fileSystem.readFile(authorityFile)
      const digest = new Bun.CryptoHasher("sha256")
        .update(authority)
        .digest("hex")
      if (trusted.has(digest)) return
      yield* prepareHome
      yield* certutil([
        "-A",
        "-d",
        nssDatabase,
        "-n",
        `${AUTHORITY_NAME} ${digest}`,
        "-t",
        "C,,",
        "-i",
        authorityFile,
      ])
      trusted.add(digest)
    })
  const trust = (authorityFiles: ReadonlyArray<string>) =>
    Effect.runPromise(
      Effect.forEach(authorityFiles, trustOne, { discard: true }).pipe(
        Effect.as<ReadonlyArray<string>>([]),
      ),
    )
  const installed = (file: string, piece: string) =>
    fileSystem.exists(file).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((present) =>
        present
          ? Effect.succeed(file)
          : Effect.fail(
              new BrowserToolError({
                message: `${piece} is not installed in this VM; the Browser's VM setup section has not run.`,
              }),
            ),
      ),
    )
  return yield* runBrowserServer({
    target: { args: ["--disable-dev-shm-usage"], environment, trust },
    runtime: () =>
      Effect.all({
        chromium: installed(BROWSER_VM_PLAYWRIGHT, "Playwright").pipe(
          Effect.flatMap(importPlaywright),
        ),
        executable: installed(BROWSER_VM_CHROME, "Chrome's headless shell"),
      }),
  })
})

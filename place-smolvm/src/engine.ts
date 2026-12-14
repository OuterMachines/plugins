import type {
  PlaceDriverHostApi,
  PlaceDriverPreparation,
} from "@outer/services/place"
import { Clock, Effect, FileSystem, Path, Stream, Schema } from "effect"
import {
  captureProcessSpawner,
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { sha256Digest } from "@outermachines/visor/shared/crypto"
import { VM_GUEST_RUNTIME_ROOT } from "@outer/gate/contracts/vm-setup"
import { unavailable } from "#smolvm/identity"
import { prepareImage } from "#smolvm/image"
import { version, cpus, diskGiB, memoryMiB } from "#smolvm/report"

const releases = {
  "darwin-arm64":
    "90cbaeef1e89403c3cba8e3219269f9f3709c83990fcea9e0015ab5a106f1060",
  "linux-arm64":
    "c8e09c7e7879788546b6ba5d86ac82f2fabcde6d270ec49b70d4e154cec23141",
  "linux-x86_64":
    "2960a9a65ec6e4c4939bd3b8eb3d9e28a39ee7992f9213fab68157ba76ff10c7",
}

export const supportedRelease = (platform: string, arch: string) =>
  platform === "darwin" && arch === "arm64"
    ? "darwin-arm64"
    : platform === "linux" && arch === "arm64"
      ? "linux-arm64"
      : platform === "linux" && arch === "x64"
        ? "linux-x86_64"
        : undefined
const output = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => (text + chunk).slice(-limit),
    ),
  )
const jobState = "/var/lib/outer-job/state"
export const smolvmTaskRuntimeRoot = VM_GUEST_RUNTIME_ROOT
export const smolvmJobRuntimeRoot = jobState + ".runtime"
const guestServer = "/usr/sbin/outer-exec-server"

export const makeEngine = (directory: string, release: keyof typeof releases) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { join } = path
    const withSpawner = yield* captureProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({
      directory: "/tmp",
      prefix: "outer-s-",
    })
    const state = join(root, "m")
    const storage = join(directory, "machines")
    const temporary = join(directory, "temporary")
    const scratch = join(root, "t")
    const prepareTemporary = fs.makeDirectory(temporary, {
      recursive: true,
      mode: 0o700,
    })
    yield* fs.makeDirectory(storage, { recursive: true, mode: 0o700 })
    yield* prepareTemporary
    yield* fs.symlink(storage, state)
    yield* fs.symlink(temporary, scratch)
    const environmentProjection = yield* makeExplicitProcessEnvironment({
      purpose: "Launch the isolated SmolVM engine",
      environment: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: root,
        TMPDIR: scratch,
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_CONFIG_HOME: join(root, "config"),
      },
    })
    const run = (file: string, args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const processHandle = yield* spawnProjectedCommand(
            makeProjectedCommand(file, args, {
              cwd: root,
              environmentProjection,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
          )
          const [stdout, stderr, code] = yield* Effect.all(
            [
              output(processHandle.stdout, 1048576),
              output(processHandle.stderr, 4096),
              processHandle.exitCode,
            ],
            { concurrency: "unbounded" },
          )
          if (Number(code) !== 0)
            return yield* Effect.fail(
              unavailable(
                `SmolVM ${args[3] ?? "installation"} failed. ${(stderr || stdout).trim()}`,
              ),
            )
          return stdout.trim()
        }),
      ).pipe(
        withSpawner,
        Effect.timeout("120 seconds"),
        Effect.mapError((cause) => unavailable(cause.message, cause)),
      )
    const name = `smolvm-${version}-${release}`
    const cli = join(directory, name, "smolvm")
    const install = Effect.scoped(
      Effect.gen(function* () {
        if (yield* fs.exists(cli)) return
        const url = `https://github.com/smol-machines/smolvm/releases/download/v${version}/${name}.tar.gz`
        const bytes = yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetch(url, { signal })
            if (!response.ok)
              throw new Error(`SmolVM download returned ${response.status}`)
            return new Uint8Array(await response.arrayBuffer())
          },
          catch: (cause) =>
            unavailable(
              `Cannot download SmolVM ${version}. ${String(cause)}`,
              cause,
            ),
        })
        if ((yield* sha256Digest(bytes)) !== "sha256:" + releases[release])
          yield* Effect.fail(
            unavailable("SmolVM download failed its SHA-256 check."),
          )
        const stage = yield* fs.makeTempDirectoryScoped({ directory })
        const archive = join(stage, "smolvm.tar.gz")
        yield* fs.writeFile(archive, bytes)
        yield* run("/usr/bin/tar", ["-xzf", archive, "-C", stage])
        yield* fs.rename(join(stage, name), join(directory, name))
      }),
    ).pipe(
      Effect.timeout("120 seconds"),
      Effect.mapError((cause) => unavailable(cause.message, cause)),
    )
    const machine = (...args: ReadonlyArray<string>) =>
      run(cli, ["--state-dir", state, "machine", ...args])
    const remove = (id: string) =>
      machine("delete", "--force", "--name", id).pipe(Effect.asVoid)
    const base = "outer-base"
    const clean = Effect.gen(function* () {
      if (!(yield* fs.exists(cli))) return
      const machines = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Array(Schema.Struct({ name: Schema.String })),
        ),
      )(yield* machine("ls", "--json"))
      for (const entry of machines)
        if (/^outer-[a-f0-9-]{36}$/u.test(entry.name)) yield* remove(entry.name)
      for (const entry of machines)
        if (/^setup-[a-f0-9]{32}$/u.test(entry.name)) yield* remove(entry.name)
      if (machines.some((entry) => entry.name === base)) yield* remove(base)
      yield* fs.remove(temporary, { recursive: true, force: true })
      yield* prepareTemporary
    }).pipe(Effect.mapError((cause) => unavailable(cause.message, cause)))
    const guestImage = join(scratch, "ubuntu.tar")
    const initialize = install.pipe(
      Effect.andThen(clean),
      Effect.andThen(
        prepareImage(
          join(directory, "images"),
          guestImage,
          release === "linux-x86_64" ? "x64" : "arm64",
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      ),
    )
    const start = (id: string, jobSocketPath?: string) =>
      Effect.gen(function* () {
        yield* machine(
          "create",
          "--name",
          id,
          "--image",
          guestImage,
          ...(jobSocketPath
            ? ["--mount-socket", jobSocketPath + ":/run/outer/gateway.sock"]
            : ["--expose-socket", "/run/outer/exec.sock"]),
          "--no-workspace",
          "--cpus",
          String(cpus),
          "--mem",
          String(memoryMiB),
          "--storage",
          String(diskGiB),
          "--overlay",
          String(diskGiB),
          "--",
          "/bin/sleep",
          "infinity",
        )
        yield* machine(
          "start",
          "--name",
          id,
          ...(jobSocketPath ? [] : ["--branchable"]),
        )
      })
    const seed = (
      id: string,
      artifact: PlaceDriverPreparation["artifact"],
      root = smolvmJobRuntimeRoot,
    ) =>
      Effect.gen(function* () {
        yield* machine(
          "exec",
          "--name",
          id,
          "--",
          "/usr/bin/install",
          "-d",
          "-m",
          "0700",
          root,
        )
        yield* machine(
          "cp",
          "--mode",
          "500",
          artifact.executablePath,
          id + ":" + join(root, artifact.manifest.identity.sha256.slice(7)),
        )
      })
    const create = (artifact: PlaceDriverPreparation["artifact"]) =>
      start(base).pipe(
        Effect.andThen(seed(base, artifact, smolvmTaskRuntimeRoot)),
        Effect.onError(() => remove(base).pipe(Effect.ignore)),
      )
    const boot = (id: string, server: string, source = base) =>
      Effect.gen(function* () {
        yield* machine("branch", "--from", source, "--name", id)
        yield* machine("cp", "--mode", "755", server, id + ":" + guestServer)
        yield* machine(
          "exec",
          "--name",
          id,
          "-d",
          "--",
          guestServer,
          "--listen-unix",
          "/run/outer",
          "--runtime-root",
          smolvmTaskRuntimeRoot,
        )
        const data = yield* machine("data-dir", "--name", id)
        return join(data, "exec.sock")
      })
    const bootJob = (
      id: string,
      artifact: PlaceDriverPreparation["artifact"],
      dial: {
        readonly instanceId: string
        readonly credential: string
        readonly jobSocketPath?: string
      },
      expiresAt: number,
      launched: PlaceDriverHostApi["dialInLaunched"],
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!dial.jobSocketPath)
            return yield* Effect.fail(
              unavailable(
                "The Gateway did not provide a private SmolVM job socket.",
              ),
            )
          yield* start(id, dial.jobSocketPath)
          const status = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({
                name: Schema.Literal(id),
                state: Schema.Literal("running"),
                pid: Schema.Int.check(Schema.isGreaterThan(1)),
              }),
            ),
          )(yield* machine("status", "--name", id, "--json"))
          yield* launched({
            instanceId: dial.instanceId,
            processId: status.pid,
          })
          yield* machine(
            "exec",
            "--name",
            id,
            "--",
            "/bin/chmod",
            "700",
            "/run/outer",
          )
          yield* seed(id, artifact)
          yield* machine(
            "cp",
            "--mode",
            "755",
            artifact.execServer.executablePath,
            id + ":" + guestServer,
          )
          const credential = yield* fs.makeTempFileScoped({ directory: root })
          yield* fs.writeFileString(
            credential,
            JSON.stringify({
              instanceId: dial.instanceId,
              credential: dial.credential,
            }),
          )
          yield* machine(
            "cp",
            "--mode",
            "600",
            credential,
            id + ":/run/outer/dial",
          )
          const remaining = expiresAt - (yield* Clock.currentTimeMillis)
          if (remaining <= 0)
            return yield* Effect.fail(
              unavailable("The SmolVM job reservation expired during boot."),
            )
          return yield* machine(
            "exec",
            "--name",
            id,
            "-d",
            "--",
            "/bin/sh",
            "-ec",
            'exec </run/outer/dial; rm /run/outer/dial; exec /usr/bin/timeout -k 2 "$@"',
            "outer-job",
            String(remaining / 1000),
            guestServer,
            "dial",
            "--socket",
            "/run/outer/gateway.sock",
            "--state-path",
            jobState,
            "--reconnect-for",
            "2s",
          ).pipe(Effect.asVoid)
        }),
      ).pipe(Effect.mapError((cause) => unavailable(cause.message, cause)))
    const seal = (id: string) =>
      Effect.gen(function* () {
        yield* machine("stop", "--name", id)
        yield* machine("start", "--name", id, "--branchable")
      })
    return { initialize, clean, remove, create, boot, bootJob, seal }
  }).pipe(Effect.mapError((cause) => unavailable(cause.message, cause)))

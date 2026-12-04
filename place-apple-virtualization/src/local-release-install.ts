import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { Clock, Config, Effect, Fiber, Schema, Stream } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import { digestFile } from "#apple-virtualization/digest"
import { AppleVirtualizationProviderConfigurationSchema } from "#apple-virtualization/provider-configuration"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST,
  decodeAppleVirtualizationRelease,
  APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION,
} from "#apple-virtualization/runtime-pack"
import {
  AppleVirtualizationRuntimePackReleaseReportSchema,
  appleVirtualizationRuntimePackProvision,
  writeAppleVirtualizationLocalProvision,
} from "#apple-virtualization/runtime-pack-release"

const PackIdSchema = Schema.Struct({ packId: Schema.String })

export function installAppleVirtualizationLocalRelease(input: {
  readonly releaseRoot: string
  readonly reportPath: string
}) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    if (process.platform !== "darwin")
      return yield* Effect.fail(
        new Error("The Apple Virtualization release installs only on macOS."),
      )
    const home = (yield* Config.String("HOME")).trim()
    const supportRoot = path.join(
      home,
      "Library",
      "Application Support",
      "Outer",
    )
    const virtualizationRoot = path.join(supportRoot, "virtualization")
    const installedRoot = path.join(virtualizationRoot, "release")
    const provisionsRoot = path.join(supportRoot, "runtime-packs", "provisions")
    const provisionFileName = `${APPLE_VIRTUALIZATION_RUNTIME_PACK_ID}.json`
    const provisionPath = path.join(provisionsRoot, provisionFileName)
    const sourceRoot = path.resolve(input.releaseRoot)
    const report = yield* fileSystem
      .readFileString(path.resolve(input.reportPath))
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              AppleVirtualizationRuntimePackReleaseReportSchema,
            ),
          ),
        ),
      )
    const release = yield* fileSystem
      .readFileString(
        path.join(sourceRoot, APPLE_VIRTUALIZATION_RUNTIME_PACK_MANIFEST),
      )
      .pipe(Effect.flatMap(decodeAppleVirtualizationRelease))
    if (release.templateSealFingerprint !== report.templateSealFingerprint)
      return yield* Effect.fail(
        new Error(
          "The release directory and its runtime-pack report name different templates.",
        ),
      )
    const otherPins = yield* fileSystem.exists(provisionsRoot).pipe(
      Effect.flatMap((exists) =>
        exists ? fileSystem.readDirectory(provisionsRoot) : Effect.succeed([]),
      ),
      Effect.flatMap((names) =>
        Effect.filter(
          names.filter(
            (name) => name.endsWith(".json") && name !== provisionFileName,
          ),
          (name) =>
            fileSystem.readFileString(path.join(provisionsRoot, name)).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(PackIdSchema)),
              ),
              Effect.map(
                (pin) => pin.packId === APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
              ),
              Effect.orElseSucceed(() => false),
            ),
        ),
      ),
    )
    if (otherPins.length > 0)
      return yield* Effect.fail(
        new Error(
          `Other provision files also pin ${APPLE_VIRTUALIZATION_RUNTIME_PACK_ID}: ${otherPins.join(", ")}. Remove them first.`,
        ),
      )
    const provision = yield* appleVirtualizationRuntimePackProvision({
      version: release.version,
      files: report.files,
      source: { kind: "local-directory", path: installedRoot },
    })
    const stamp = yield* Clock.currentTimeMillis
    const stagingRoot = path.join(
      virtualizationRoot,
      `.release-installing-${String(stamp)}`,
    )
    const previousRoot = path.join(
      virtualizationRoot,
      "previous-releases",
      `release-${String(stamp)}`,
    )
    const hadPrevious = yield* fileSystem.exists(installedRoot)
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(path.join(stagingRoot, "linux"), {
        recursive: true,
      })
      for (const file of report.files) {
        const staged = path.join(stagingRoot, file.path)
        yield* fileSystem.copyFile(path.join(sourceRoot, file.path), staged)
        if (file.executable) yield* fileSystem.chmod(staged, 0o755)
        const copied = yield* digestFile({ path: staged })
        if (copied.digest !== file.sha256 || copied.bytes !== file.bytes)
          yield* Effect.fail(
            new Error(
              `The release file ${file.path} differs from the built runtime pack.`,
            ),
          )
      }
      yield* configureStagedRelease(stagingRoot)
      if (hadPrevious) {
        yield* fileSystem.makeDirectory(path.dirname(previousRoot), {
          recursive: true,
        })
        yield* fileSystem.rename(installedRoot, previousRoot)
      }
      const restorePrevious = hadPrevious
        ? fileSystem.rename(previousRoot, installedRoot).pipe(Effect.ignore)
        : Effect.void
      yield* fileSystem
        .rename(stagingRoot, installedRoot)
        .pipe(Effect.tapError(() => restorePrevious))
      yield* writeAppleVirtualizationLocalProvision({
        provisionPath,
        provision,
      }).pipe(
        Effect.tapError(() =>
          fileSystem
            .rename(installedRoot, stagingRoot)
            .pipe(Effect.ignore, Effect.andThen(restorePrevious)),
        ),
      )
    }).pipe(
      Effect.onError(() =>
        fileSystem
          .remove(stagingRoot, { recursive: true, force: true })
          .pipe(Effect.ignore),
      ),
    )
    const removedPreviousRoots = hadPrevious
      ? yield* removeOlderPreviousReleases(previousRoot)
      : []
    return {
      version: release.version,
      templateSealFingerprint: release.templateSealFingerprint,
      helperArtifactDigest:
        release.helperAttestationPolicy.expectedHelperArtifactDigest,
      installedRoot,
      previousRoot: hadPrevious ? previousRoot : null,
      removedPreviousRoots,
      provisionPath,
    }
  })
}

function removeOlderPreviousReleases(keptRoot: string) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const path = yield* Path
    const previousReleasesRoot = path.dirname(keptRoot)
    const olderRoots = (yield* fileSystem.readDirectory(previousReleasesRoot))
      .filter((name) => name.startsWith("release-"))
      .map((name) => path.join(previousReleasesRoot, name))
      .filter((root) => root !== keptRoot)
    const removed = yield* Effect.forEach(olderRoots, (root) =>
      fileSystem.remove(root, { recursive: true }).pipe(
        Effect.as(root),
        Effect.orElseSucceed(() => null),
      ),
    )
    return removed.filter((root) => root !== null)
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
}

function configureStagedRelease(stagingRoot: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem
      const path = yield* Path
      const stateRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "outer-apple-release-configure-",
      })
      const privateStateRoot = path.join(
        yield* fileSystem.realPath(stateRoot),
        "provider",
      )
      const environmentProjection =
        yield* makeRuntimeExecutableEnvironmentProjection({
          projectionClass: "confinement_provider_host",
          launchDeclaration: {},
        })
      const handle = yield* spawnProjectedCommand(
        makeProjectedCommand(
          path.join(stagingRoot, APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT),
          [
            "configure",
            JSON.stringify({
              schemaVersion: APPLE_VIRTUALIZATION_CONFIGURE_SCHEMA_VERSION,
              computerId: "computer:local-release-install",
              gatewayInstanceRef:
                "gateway-computer:computer:local-release-install",
              privateStateRoot,
            }),
          ],
          {
            detached: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "inherit",
            environmentProjection,
          },
        ),
      )
      const stdout = yield* Stream.mkString(
        Stream.decodeText(handle.stdout),
      ).pipe(Effect.forkScoped)
      const exitCode = Number(yield* handle.exitCode)
      const output = yield* Fiber.join(stdout)
      if (exitCode !== 0)
        yield* Effect.fail(
          new Error(
            `The staged release's configurator exited with ${String(exitCode)}.`,
          ),
        )
      const configuration = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(AppleVirtualizationProviderConfigurationSchema),
      )(output.trim())
      const stagedRoot = yield* fileSystem.realPath(stagingRoot)
      if (
        configuration.helperPath !==
          path.join(stagedRoot, "OuterVirtualizationBroker") ||
        configuration.templateRoots.linux !== path.join(stagedRoot, "linux")
      )
        yield* Effect.fail(
          new Error(
            "The staged release configured a helper or template outside itself.",
          ),
        )
    }),
  )
}

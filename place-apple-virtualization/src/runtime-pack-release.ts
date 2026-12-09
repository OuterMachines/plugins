import { APPLE_NETWORK_CARD_PROGRAM } from "@outermachines/visor/apple/network-card"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import {
  type RuntimePackProvision,
  RuntimePackProvisionSchema,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect, Schema } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import {
  type AppleVirtualizationIdentity,
  appleVirtualizationLinuxIdentity,
} from "#apple-virtualization/driver"
import {
  AppleVirtualizationSha256DigestSchema,
  digestFile,
} from "@outermachines/visor/apple/digest"
import { observeAppleVirtualizationHelper } from "@outermachines/visor/apple/helper-observation"
import { AppleVirtualizationTemplateService } from "@outermachines/visor/apple/template"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  AppleVirtualizationRuntimePackReleaseSchema,
  APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION,
} from "#apple-virtualization/runtime-pack"
import { VIRTUALIZATION_HELPER_ATTESTATION_POLICY_SCHEMA_VERSION } from "@outermachines/visor/apple/helper-attestation"
import { APPLE_LINUX_TEMPLATE_SOURCE_DATE_EPOCH } from "@outermachines/visor/apple/linux-template/build"

const AppleVirtualizationRuntimePackFileSchema = Schema.Struct({
  path: Schema.String.check(
    Schema.isPattern(/^(?:linux\/|macos\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/u),
  ),
  sha256: AppleVirtualizationSha256DigestSchema,
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  executable: Schema.Boolean,
})
export type AppleVirtualizationRuntimePackFile = Schema.Schema.Type<
  typeof AppleVirtualizationRuntimePackFileSchema
>

export const AppleVirtualizationRuntimePackReleaseReportSchema = Schema.Struct({
  archivePath: Schema.String,
  archiveBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  archiveSha256: AppleVirtualizationSha256DigestSchema,
  templateSealFingerprint: AppleVirtualizationSha256DigestSchema,
  files: Schema.Array(AppleVirtualizationRuntimePackFileSchema).check(
    Schema.isMinLength(1),
  ),
  releaseReady: Schema.Boolean,
  provision: Schema.NullOr(RuntimePackProvisionSchema),
  localProvision: Schema.NullOr(RuntimePackProvisionSchema),
})
const encodeReleaseReport = Schema.encodeEffect(
  Schema.fromJsonString(AppleVirtualizationRuntimePackReleaseReportSchema),
)

const ARCHIVE_SPEC_FILE = ".archive.mtree"

const archiveSpec = (
  files: ReadonlyArray<AppleVirtualizationRuntimePackFile>,
) =>
  [
    "#mtree",
    ...files.map(
      (file) =>
        `${file.path} type=file uid=0 gid=0 uname= gname= mode=${file.executable ? "0755" : "0644"} time=${String(APPLE_LINUX_TEMPLATE_SOURCE_DATE_EPOCH)}.0 contents=${file.path}`,
    ),
    "",
  ].join("\n")

export function appleVirtualizationRuntimePackProvision(input: {
  readonly identity?: AppleVirtualizationIdentity
  readonly version: string
  readonly files: ReadonlyArray<AppleVirtualizationRuntimePackFile>
  readonly source:
    | {
        readonly kind: "https-archive"
        readonly url: string
        readonly mediaType: "application/gzip"
        readonly bytes: number
        readonly sha256: string
        readonly immutability: {
          readonly kind: "version"
          readonly value: string
        }
      }
    | { readonly kind: "local-directory"; readonly path: string }
}) {
  const identity = input.identity ?? appleVirtualizationLinuxIdentity
  return validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: identity.runtimePackId,
    version: input.version,
    provider: { providerId: identity.providerId },
    managedTargets: [
      {
        target: {
          platform: "darwin",
          architecture: "arm64",
          compatibilityTier: "native",
        },
        source: input.source,
        files: input.files,
        entrypoints: [
          {
            name: APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
            path: APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
            kind: "executable",
          },
        ],
        totalBytes: input.files.reduce((total, file) => total + file.bytes, 0),
      },
    ],
    ambientWitnesses: [],
    manualRemediation: null,
    dependencies: [],
    revoked: false,
  })
}

export function writeAppleVirtualizationLocalProvision(input: {
  readonly provisionPath: string
  readonly provision: RuntimePackProvision
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const path = yield* Path
      const provisionsRoot = path.dirname(input.provisionPath)
      yield* fs.makeDirectory(provisionsRoot, { recursive: true })
      const pending = yield* fs.makeTempFileScoped({
        directory: provisionsRoot,
        prefix: ".provision-",
      })
      yield* fs.writeFileString(
        pending,
        `${JSON.stringify(input.provision, null, 2)}\n`,
      )
      yield* fs.rename(pending, input.provisionPath)
    }),
  )
}

export function buildAppleVirtualizationRuntimePackArchive(input: {
  readonly templateRoot: string
  readonly helperPath: string
  readonly networkPath: string
  readonly installerPath: string
  readonly outputRoot: string
  readonly candidate: boolean
  readonly sourceUrl?: string
  readonly localRelease?: {
    readonly releaseRoot: string
    readonly provisionPath: string
  }
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const path = yield* Path
    const templates = yield* AppleVirtualizationTemplateService
    const template = yield* templates.load(input.templateRoot)
    if (template.manifest.guest.platform !== "linux")
      return yield* Effect.fail(
        new Error(
          "The automatic runtime pack requires a sealed Linux guest template.",
        ),
      )
    yield* fs.makeDirectory(input.outputRoot, { recursive: true })
    const stage = yield* fs.makeTempDirectoryScoped({
      directory: input.outputRoot,
      prefix: "release-stage-",
    })
    yield* fs.makeDirectory(path.join(stage, "linux"))
    const artifactNames = [
      "template.json",
      ...Object.values(template.manifest.artifacts).flatMap((artifact) =>
        artifact ? [artifact.fileName] : [],
      ),
    ].sort()
    for (const name of artifactNames)
      yield* fs.copyFile(
        path.join(input.templateRoot, name),
        path.join(stage, "linux", name),
      )
    const helperFileName = "visor-apple-helper"
    yield* fs.copyFile(input.helperPath, path.join(stage, helperFileName))
    yield* fs.copyFile(
      input.installerPath,
      path.join(stage, APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT),
    )
    yield* fs.copyFile(
      input.networkPath,
      path.join(stage, APPLE_NETWORK_CARD_PROGRAM),
    )
    yield* fs.chmod(path.join(stage, helperFileName), 0o755)
    yield* fs.chmod(path.join(stage, APPLE_NETWORK_CARD_PROGRAM), 0o755)
    yield* fs.chmod(
      path.join(stage, APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT),
      0o755,
    )
    const helper = yield* digestFile({ path: path.join(stage, helperFileName) })
    const manifestName = input.candidate
      ? "release-candidate.json"
      : "release.json"
    if (input.candidate) {
      yield* fs.writeFileString(
        path.join(stage, manifestName),
        `${JSON.stringify({ schemaVersion: "outer.apple-virtualization.release-candidate.v1", version: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION, helperFileName, helperArtifactDigest: helper.digest, templateSealFingerprint: template.manifest.sealFingerprint, signing: "release_required", publication: "release_required" })}\n`,
      )
    } else {
      const observed = yield* observeAppleVirtualizationHelper({
        helperPath: path.join(stage, helperFileName),
      })
      const release = yield* Schema.decodeUnknownEffect(
        AppleVirtualizationRuntimePackReleaseSchema,
      )({
        schemaVersion: APPLE_VIRTUALIZATION_RELEASE_SCHEMA_VERSION,
        version: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
        helperFileName,
        templateDirectory: "linux",
        templateSealFingerprint: template.manifest.sealFingerprint,
        helperAttestationPolicy: {
          schemaVersion:
            VIRTUALIZATION_HELPER_ATTESTATION_POLICY_SCHEMA_VERSION,
          protocolVersion: observed.protocolVersion,
          expectedHelperArtifactDigest: observed.helperArtifactDigest,
          maximumObservationAgeMs: 60_000,
          maximumFutureSkewMs: 5_000,
        },
      })
      yield* fs.writeFileString(
        path.join(stage, manifestName),
        `${JSON.stringify(release)}\n`,
      )
    }
    const paths = [
      helperFileName,
      APPLE_NETWORK_CARD_PROGRAM,
      APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
      manifestName,
      ...artifactNames.map((name) => `linux/${name}`),
    ].sort()
    const files = yield* Effect.forEach(paths, (relativePath) =>
      Effect.gen(function* () {
        const file = yield* digestFile({ path: path.join(stage, relativePath) })
        return {
          path: relativePath,
          sha256: file.digest,
          bytes: file.bytes,
          executable:
            relativePath === helperFileName ||
            relativePath === APPLE_NETWORK_CARD_PROGRAM ||
            relativePath === APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
        }
      }),
    )
    yield* fs.writeFileString(
      path.join(stage, ARCHIVE_SPEC_FILE),
      archiveSpec(files),
    )
    const archivePath = path.join(
      input.outputRoot,
      `outer-apple-virtualization-linux-${APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION}-darwin-arm64${input.candidate ? "-candidate" : ""}.tar.gz`,
    )
    const projection = yield* makeRuntimeExecutableEnvironmentProjection({
      projectionClass: "confinement_provider_host",
      launchDeclaration: {},
    })
    const exitCode = yield* Effect.scoped(
      spawnProjectedCommand(
        makeProjectedCommand(
          "/usr/bin/tar",
          [
            "--format",
            "pax",
            "--options",
            "gzip:!timestamp",
            "-czf",
            archivePath,
            `@${ARCHIVE_SPEC_FILE}`,
          ],
          {
            cwd: stage,
            environmentProjection: projection,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
          },
        ),
      ).pipe(Effect.flatMap((child) => child.exitCode)),
    )
    if (Number(exitCode) !== 0)
      return yield* Effect.fail(
        new Error("The Linux runtime pack archive command failed."),
      )
    const archive = yield* digestFile({ path: archivePath })
    const provision =
      !input.candidate && input.sourceUrl
        ? yield* appleVirtualizationRuntimePackProvision({
            version: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
            files,
            source: {
              kind: "https-archive",
              url: input.sourceUrl,
              mediaType: "application/gzip",
              bytes: archive.bytes,
              sha256: archive.digest,
              immutability: {
                kind: "version",
                value: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
              },
            },
          })
        : null
    const localRelease = input.localRelease
    const localProvision =
      !input.candidate && localRelease
        ? yield* Effect.gen(function* () {
            for (const name of [
              manifestName,
              APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
            ]) {
              yield* fs.remove(path.join(localRelease.releaseRoot, name), {
                force: true,
              })
              yield* fs.copyFile(
                path.join(stage, name),
                path.join(localRelease.releaseRoot, name),
              )
            }
            yield* fs.chmod(
              path.join(
                localRelease.releaseRoot,
                APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
              ),
              0o755,
            )
            for (const file of files) {
              const installed = yield* digestFile({
                path: path.join(localRelease.releaseRoot, file.path),
              })
              if (
                installed.digest !== file.sha256 ||
                installed.bytes !== file.bytes
              )
                return yield* Effect.fail(
                  new Error(
                    `The local release file ${file.path} differs from the archived release.`,
                  ),
                )
            }
            const local = yield* appleVirtualizationRuntimePackProvision({
              version: APPLE_VIRTUALIZATION_RUNTIME_PACK_VERSION,
              files,
              source: {
                kind: "local-directory",
                path: localRelease.releaseRoot,
              },
            })
            yield* writeAppleVirtualizationLocalProvision({
              provisionPath: localRelease.provisionPath,
              provision: local,
            })
            return local
          })
        : null
    const report: Schema.Schema.Type<
      typeof AppleVirtualizationRuntimePackReleaseReportSchema
    > = {
      archivePath,
      archiveBytes: archive.bytes,
      archiveSha256: archive.digest,
      templateSealFingerprint: template.manifest.sealFingerprint,
      files,
      releaseReady: !input.candidate,
      provision,
      localProvision,
    }
    yield* fs.writeFileString(
      path.join(input.outputRoot, "runtime-pack-release.json"),
      `${yield* encodeReleaseReport(report)}\n`,
    )
    return report
  })
}

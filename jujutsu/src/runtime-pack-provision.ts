import {
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
  validateRuntimePackProvision,
  type RuntimePackProvisionTarget,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const JUJUTSU_RUNTIME_PACK_ID = "outer.jujutsu"
export const JUJUTSU_RUNTIME_PACK_ENTRYPOINT = "jj"
export const JUJUTSU_RUNTIME_PACK_VERSION = "0.33.0"

const assetUrl = (assetName: string) =>
  `https://github.com/jj-vcs/jj/releases/download/v${JUJUTSU_RUNTIME_PACK_VERSION}/${assetName}`

const documentationFiles = [
  {
    path: "LICENSE",
    sha256:
      "sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
    bytes: 11_358,
    executable: false,
  },
  {
    path: "README.md",
    sha256:
      "sha256:5dc04173c2e0ec26d2e30c4b483964f392925980787b28a6abe0bf4924519155",
    bytes: 17_683,
    executable: false,
  },
] as const

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly assetName: string
  readonly sourceBytes: number
  readonly sourceSha256: `sha256:${string}`
  readonly binaryBytes: number
  readonly binarySha256: `sha256:${string}`
}) {
  return {
    target: input.target,
    source: {
      kind: "https-archive",
      url: assetUrl(input.assetName),
      redirectOrigins: ["https://release-assets.githubusercontent.com"],
      mediaType: "application/gzip",
      bytes: input.sourceBytes,
      sha256: input.sourceSha256,
      immutability: { kind: "version", value: JUJUTSU_RUNTIME_PACK_VERSION },
    },
    files: [
      ...documentationFiles,
      {
        path: JUJUTSU_RUNTIME_PACK_ENTRYPOINT,
        sha256: input.binarySha256,
        bytes: input.binaryBytes,
        executable: true,
      },
    ],
    entrypoints: [
      {
        name: JUJUTSU_RUNTIME_PACK_ENTRYPOINT,
        path: JUJUTSU_RUNTIME_PACK_ENTRYPOINT,
        kind: "executable",
      },
    ],
    totalBytes:
      documentationFiles[0].bytes +
      documentationFiles[1].bytes +
      input.binaryBytes,
  }
}

const darwinArm64 = {
  assetName: "jj-v0.33.0-aarch64-apple-darwin.tar.gz",
  sourceBytes: 8_766_894,
  sourceSha256:
    "sha256:1ba71332ab6ddf578cfb0d74f781c3e06a48125312b31cdd44789941ff6f8b5c",
  binaryBytes: 21_274_336,
  binarySha256:
    "sha256:355b1971cd8cf1df2eeefcb439854ceba129b77945bd40a0f612db6a50ec3a81",
} as const
const darwinX64 = {
  assetName: "jj-v0.33.0-x86_64-apple-darwin.tar.gz",
  sourceBytes: 9_256_349,
  sourceSha256:
    "sha256:63c48d3899b52eb26ac0a3258101fff4765f74c4ceb70eae3dd8350126a73cf5",
  binaryBytes: 23_160_660,
  binarySha256:
    "sha256:e967298d8d4d067bfdfbcdb9756817bd95277ce90a21096ae3e60774ae93c8d8",
} as const
const linuxArm64 = {
  assetName: "jj-v0.33.0-aarch64-unknown-linux-musl.tar.gz",
  sourceBytes: 8_878_572,
  sourceSha256:
    "sha256:2ce8822f2161d4eaee96ce2bc7d6f791ace38913db02487116103d41c8b58ca4",
  binaryBytes: 22_894_216,
  binarySha256:
    "sha256:7969f37bbaadc37fffb4bf38b2a79b8e3c27220e499493c77f3765068c0d00f8",
} as const
const linuxX64 = {
  assetName: "jj-v0.33.0-x86_64-unknown-linux-musl.tar.gz",
  sourceBytes: 9_510_782,
  sourceSha256:
    "sha256:2703e13b3d5623aa67e19358b257fe5a761faa883bd0bd716d0b1c801a214093",
  binaryBytes: 25_154_928,
  binarySha256:
    "sha256:9a96670a09a260c5e1381eda2a49f4033f358e0be321af23e424d1bdbdf5c76a",
} as const

export const jujutsuLinuxAssetUrls = {
  arm64: assetUrl(linuxArm64.assetName),
  x64: assetUrl(linuxX64.assetName),
} as const

export const jujutsuRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: JUJUTSU_RUNTIME_PACK_ID,
    version: JUJUTSU_RUNTIME_PACK_VERSION,
    provider: { providerId: "jujutsu" },
    managedTargets: [
      managedTarget({
        target: {
          platform: "darwin",
          architecture: "arm64",
          compatibilityTier: "native",
        },
        ...darwinArm64,
      }),
      managedTarget({
        target: {
          platform: "darwin",
          architecture: "x64",
          compatibilityTier: "native",
        },
        ...darwinX64,
      }),
      managedTarget({
        target: {
          platform: "darwin",
          architecture: "x64",
          compatibilityTier: "baseline",
        },
        ...darwinX64,
      }),
      managedTarget({
        target: {
          platform: "linux",
          architecture: "arm64",
          compatibilityTier: "native",
        },
        ...linuxArm64,
      }),
      managedTarget({
        target: {
          platform: "linux",
          architecture: "x64",
          compatibilityTier: "native",
        },
        ...linuxX64,
      }),
      managedTarget({
        target: {
          platform: "linux",
          architecture: "x64",
          compatibilityTier: "baseline",
        },
        ...linuxX64,
      }),
    ],
    ambientWitnesses: [
      {
        witnessId: "outer.jujutsu.owner-local",
        versionPolicy: "minimum",
        discovery: [{ kind: "executable-name", value: "jj" }],
        versionCommand: {
          executableName: "jj",
          args: ["--version"],
          outputPattern:
            "^jj (?<version>[0-9]+\\.[0-9]+\\.[0-9]+)(?:-[a-f0-9]{40})?$",
        },
        requiredEntrypoints: ["jj"],
        provenanceClasses: ["package-manager", "operator-managed"],
        requiredEnvironment: [],
        closureRequirements: [
          {
            closureId: "outer.jujutsu.entrypoint",
            kind: "file",
            source: { kind: "entrypoint", entrypointName: "jj" },
            maximumFiles: 1,
            maximumBytes: 1_000_000_000,
          },
        ],
      },
    ],
    manualRemediation: {
      responsibleParty: "user",
      summary: "Install Jujutsu 0.33 or newer on the selected computer.",
      instructions:
        "Install Jujutsu 0.33 or newer through an approved package manager, retain the shared compatible Git installation, then recheck Runtime Pack convergence.",
      documentationUrl: "https://jj-vcs.github.io/jj/latest/install-and-setup/",
    },
    dependencies: [
      {
        packId: "outer.git",
        versionRange: "^2.39.0",
        requiredEntrypoints: ["git"],
      },
    ],
    revoked: false,
  }),
)

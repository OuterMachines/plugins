import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const CUA_DRIVER_PACK_ID = "trycua.cua-driver"
export const CUA_DRIVER_VERSION = "0.57.0"
export const CUA_DRIVER_VERSION_RANGE = `>=${CUA_DRIVER_VERSION} <0.57.1`
export const CUA_DRIVER_ENTRYPOINT = "cua-driver"
export const CUA_DRIVER_BUNDLE_IDENTIFIER = "com.trycua.driver"

type ReleasePlatform = "darwin-universal" | "linux-arm64" | "linux-x86_64"

const releaseRoot = (platform: ReleasePlatform) =>
  `cua-driver-rs-${CUA_DRIVER_VERSION}-${platform}`

export const CUA_DRIVER_APP_PATH = `${releaseRoot("darwin-universal")}/CuaDriver.app`

const darwinFiles = [
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/CodeResources`,
    sha256:
      "sha256:7767115d2ded82e3c68c07c16edc0737e601dbabcc76a80761c5e7b21efc23d3",
    bytes: 1_716,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/Info.plist`,
    sha256:
      "sha256:c5b4b661c67f3663ebe043e0372f8d23a832ede5ad57de0a3f55d0407dc42101",
    bytes: 1_223,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/MacOS/cua-cursor-theme`,
    sha256:
      "sha256:71a68dbda396075561d084bb36f8aae5274299836b6145bf9a488b314f91c05c",
    bytes: 3_683_808,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/MacOS/cua-driver`,
    sha256:
      "sha256:db6123373f3bce63371d953b38c943d480ec65cd771b6c46c580584f2e7e9b22",
    bytes: 53_218_784,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/Resources/AppIcon.icns`,
    sha256:
      "sha256:a23ece4fd5e883b511890fd917f3480141aa20a73ed1a862a98c50de984ab793",
    bytes: 687_131,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/_CodeSignature/CodeResources`,
    sha256:
      "sha256:0f567541f6ffca438f9bbe97ecb5bc214c402199d8efb7dfcf69bcc8dc93d941",
    bytes: 2_999,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/embedded.provisionprofile`,
    sha256:
      "sha256:6d0ef96f919a526c5245089d62319f53c81345a0a92cc3ef2a5911ca2e871b91",
    bytes: 12_308,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/LICENSE`,
    sha256:
      "sha256:c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
    bytes: 1_069,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/THIRD_PARTY_NOTICES.md`,
    sha256:
      "sha256:5860ee54b73d3d84f8af8a3c3fc996739755297d91e259314416378548ee8f6d",
    bytes: 9_965,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/cua-cursor-theme`,
    sha256:
      "sha256:71a68dbda396075561d084bb36f8aae5274299836b6145bf9a488b314f91c05c",
    bytes: 3_683_808,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/cua-driver`,
    sha256:
      "sha256:8e725433c89433b9ce4fc893c6fb30da60fadae4286c598d61b24b2a5f09a3ca",
    bytes: 53_218_464,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/cua_driver_abi.h`,
    sha256:
      "sha256:e952620e41ac81b2d900886c7b0a24ebc6268a4edb8df88cc9971ae34af4ba0d",
    bytes: 7_762,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/cua_driver_node_runtime.node`,
    sha256:
      "sha256:664ac158e32fec7f3fc7aed2ab802ad78f4f8a693c14c52cb8f54bd87ad8e66a",
    bytes: 1_774_720,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/libcua_driver_sdk.dylib`,
    sha256:
      "sha256:eff35142ce00862b1482ab03e92a8ee8544c4f0b1d8f4d5e3a6f28cf90a9621a",
    bytes: 42_767_824,
    executable: true,
  },
] as const

const linuxArm64Files = [
  {
    path: `${releaseRoot("linux-arm64")}/LICENSE`,
    sha256:
      "sha256:c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
    bytes: 1_069,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/THIRD_PARTY_NOTICES.md`,
    sha256:
      "sha256:5860ee54b73d3d84f8af8a3c3fc996739755297d91e259314416378548ee8f6d",
    bytes: 9_965,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/cua-cursor-theme`,
    sha256:
      "sha256:613e4fdb8fc1f72e10324d1f8c77e56c0b90f79110b9a8c391dd4af5725d1e77",
    bytes: 1_827_440,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/cua-driver`,
    sha256:
      "sha256:b71df6eebbcf6878e9379b1aeddb67b00f99a7b6a047c0aa658161dba57247c6",
    bytes: 32_955_184,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/cua_driver_abi.h`,
    sha256:
      "sha256:e952620e41ac81b2d900886c7b0a24ebc6268a4edb8df88cc9971ae34af4ba0d",
    bytes: 7_762,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/cua_driver_node_runtime.node`,
    sha256:
      "sha256:08a3de59f13200d41adadd8a2546814d8243c9a9d04bfb7f136ea527898cd2b7",
    bytes: 1_009_192,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/libcua_driver_sdk.so`,
    sha256:
      "sha256:889aba150fec9ab4428b7ee9bb98fb6b8fff5450592b19b821defbdd723e9b2b",
    bytes: 28_343_696,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/README.md`,
    sha256:
      "sha256:359bc52eb9639b7242a05d597e4a2ac6d0ea91622d4d4eed89412b594d5f2e17",
    bytes: 8_974,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/install.sh`,
    sha256:
      "sha256:1f36c163562d8d7a3a711e69625adc33895a511a1ca0f2bb8f516c3aca0906fb",
    bytes: 1_932,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/winrects@cua/extension.js`,
    sha256:
      "sha256:80903729beb0f4d87fc6e70ee302e969706c70e05ce41e268e5bae87ca43ac4e",
    bytes: 41_902,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/winrects@cua/metadata.json`,
    sha256:
      "sha256:1853170d66280f1a096af0e33bb400e3740cddf07bf3e2f1e3bbeaf33550e1d0",
    bytes: 231,
    executable: false,
  },
] as const

const linuxX64Files = [
  {
    path: `${releaseRoot("linux-x86_64")}/LICENSE`,
    sha256:
      "sha256:c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
    bytes: 1_069,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/THIRD_PARTY_NOTICES.md`,
    sha256:
      "sha256:5860ee54b73d3d84f8af8a3c3fc996739755297d91e259314416378548ee8f6d",
    bytes: 9_965,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/cua-cursor-theme`,
    sha256:
      "sha256:5df6952de68df133f779fb96f9a992856db089ad891b2b0dc3b5fd7780de2a53",
    bytes: 2_167_088,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/cua-driver`,
    sha256:
      "sha256:07fe7be4b4b0c5d74db853225f9513196482e754c80a3a6f7ce0066c543f1c03",
    bytes: 37_438_032,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/cua_driver_abi.h`,
    sha256:
      "sha256:e952620e41ac81b2d900886c7b0a24ebc6268a4edb8df88cc9971ae34af4ba0d",
    bytes: 7_762,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/cua_driver_node_runtime.node`,
    sha256:
      "sha256:ebf38ebd3ffcd60e860b98bbf91de7164c8e8de6922c8222792a2fefad204d72",
    bytes: 972_472,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/libcua_driver_sdk.so`,
    sha256:
      "sha256:2beb514fe18934d356005aa3bf11b4930cd326e49fd8d6e272c0e13241ecb037",
    bytes: 32_389_144,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/README.md`,
    sha256:
      "sha256:359bc52eb9639b7242a05d597e4a2ac6d0ea91622d4d4eed89412b594d5f2e17",
    bytes: 8_974,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/install.sh`,
    sha256:
      "sha256:1f36c163562d8d7a3a711e69625adc33895a511a1ca0f2bb8f516c3aca0906fb",
    bytes: 1_932,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/winrects@cua/extension.js`,
    sha256:
      "sha256:80903729beb0f4d87fc6e70ee302e969706c70e05ce41e268e5bae87ca43ac4e",
    bytes: 41_902,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/winrects@cua/metadata.json`,
    sha256:
      "sha256:1853170d66280f1a096af0e33bb400e3740cddf07bf3e2f1e3bbeaf33550e1d0",
    bytes: 231,
    executable: false,
  },
] as const

type ReleaseFile = {
  readonly path: string
  readonly sha256: `sha256:${string}`
  readonly bytes: number
  readonly executable: boolean
}

function managedTarget(input: {
  readonly target: RuntimePackProvisionTarget
  readonly platform: ReleasePlatform
  readonly archiveSha256: `sha256:${string}`
  readonly archiveBytes: number
  readonly files: ReadonlyArray<ReleaseFile>
  readonly entrypointPath: string
}) {
  return {
    target: input.target,
    source: {
      kind: "https-archive" as const,
      url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${releaseRoot(input.platform)}.tar.gz`,
      redirectOrigins: ["https://release-assets.githubusercontent.com"],
      mediaType: "application/gzip" as const,
      bytes: input.archiveBytes,
      sha256: input.archiveSha256,
      immutability: { kind: "version" as const, value: CUA_DRIVER_VERSION },
    },
    files: [...input.files],
    entrypoints: [
      {
        name: CUA_DRIVER_ENTRYPOINT,
        path: input.entrypointPath,
        kind: "executable" as const,
      },
    ],
    totalBytes: input.files.reduce((total, file) => total + file.bytes, 0),
  }
}

const darwin = (target: RuntimePackProvisionTarget) =>
  managedTarget({
    target,
    platform: "darwin-universal",
    archiveSha256:
      "sha256:e0a95a437dd6f6f0774886052646e62f61a5e77bc511d4a6f5a83efadaad117d",
    archiveBytes: 70_221_473,
    files: darwinFiles,
    entrypointPath: `${CUA_DRIVER_APP_PATH}/Contents/MacOS/cua-driver`,
  })

export const cuaDriverRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: CUA_DRIVER_PACK_ID,
    version: CUA_DRIVER_VERSION,
    provider: { providerId: "computer-use" },
    managedTargets: [
      darwin({
        platform: "darwin",
        architecture: "arm64",
        compatibilityTier: "native",
      }),
      darwin({
        platform: "darwin",
        architecture: "x64",
        compatibilityTier: "native",
      }),
      darwin({
        platform: "darwin",
        architecture: "x64",
        compatibilityTier: "baseline",
      }),
      managedTarget({
        target: {
          platform: "linux",
          architecture: "arm64",
          compatibilityTier: "native",
        },
        platform: "linux-arm64",
        archiveSha256:
          "sha256:bcdb1c8d647bacdf6f5c02b6d370fa017d1a9c594059a7d911cbbb8249447a98",
        archiveBytes: 28_191_149,
        files: linuxArm64Files,
        entrypointPath: `${releaseRoot("linux-arm64")}/cua-driver`,
      }),
      managedTarget({
        target: {
          platform: "linux",
          architecture: "x64",
          compatibilityTier: "native",
        },
        platform: "linux-x86_64",
        archiveSha256:
          "sha256:31888739dd860ae809d9650ad4cddb1dc48297688bc9233f6094d4d3a5a3e3db",
        archiveBytes: 30_289_104,
        files: linuxX64Files,
        entrypointPath: `${releaseRoot("linux-x86_64")}/cua-driver`,
      }),
    ],
    ambientWitnesses: [],
    manualRemediation: {
      responsibleParty: "user",
      summary: `Outer downloads Cua Driver ${CUA_DRIVER_VERSION}, signed and notarized by Cua AI, for computer use on this Mac, and its Linux build for the desktop of a Space's Linux VM.`,
      instructions: `Allow Outer to download the signed Cua Driver ${CUA_DRIVER_VERSION} release, then recheck Runtime Pack convergence. Outer never runs a separately installed CuaDriver.app.`,
      documentationUrl: "https://cua.ai/docs/cua-driver",
    },
    dependencies: [],
    revoked: false,
  }),
)

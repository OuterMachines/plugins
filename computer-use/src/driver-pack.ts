import {
  type RuntimePackProvisionTarget,
  validateRuntimePackProvision,
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const CUA_DRIVER_PACK_ID = "trycua.cua-driver"
export const CUA_DRIVER_VERSION = "0.73.7"
export const CUA_DRIVER_VERSION_RANGE = `>=${CUA_DRIVER_VERSION} <0.73.8`
export const CUA_DRIVER_ENTRYPOINT = "cua-driver"
export const CUA_DRIVER_BUNDLE_IDENTIFIER = "com.trycua.driver"
export const CUA_DRIVER_QUIET_ENVIRONMENT = {
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
} as const
export const CUA_DRIVER_QUIET_ASSIGNMENTS = Object.entries(
  CUA_DRIVER_QUIET_ENVIRONMENT,
).map(([name, value]) => `${name}=${value}`)

type ReleasePlatform = "darwin-universal" | "linux-arm64" | "linux-x86_64"

const releaseRoot = (platform: ReleasePlatform) =>
  `cua-driver-rs-${CUA_DRIVER_VERSION}-${platform}`

export const CUA_DRIVER_APP_PATH = `${releaseRoot("darwin-universal")}/CuaDriver.app`

const darwinFiles = [
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/CodeResources`,
    sha256:
      "sha256:fddd1dced448231b130434ef179b19fd6447b65e246b1c3f9af0f9b9fe7a18b8",
    bytes: 1_716,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/Info.plist`,
    sha256:
      "sha256:c43c43a83b2f078b7cf56e768bd52d7a01bb91282be6d5c313aacd5d11e4a997",
    bytes: 1_223,
    executable: false,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/MacOS/cua-cursor-theme`,
    sha256:
      "sha256:ec15728eb436d3ad775ed0ab5c003985695a331607979986e669dea49d22aa8c",
    bytes: 3_683_808,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/CuaDriver.app/Contents/MacOS/cua-driver`,
    sha256:
      "sha256:95adb77a094b5bf58ef9b544945b91629b2b5b62809ae90266f1023659669b56",
    bytes: 54_743_296,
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
      "sha256:c74414090ac46a6fad014720dbe81850bf196be1436e465b8f32f56df343712a",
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
      "sha256:ec15728eb436d3ad775ed0ab5c003985695a331607979986e669dea49d22aa8c",
    bytes: 3_683_808,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/cua-driver`,
    sha256:
      "sha256:3bca0ed6c628c17e58d0d4fdb14b9a73defdc573994da4aac02513b80e773b05",
    bytes: 54_742_976,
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
      "sha256:6fbdff5aa2786e6eac62ef944d0f438e709e491f8d52cfa0322ae2e09e494ccc",
    bytes: 1_774_720,
    executable: true,
  },
  {
    path: `${releaseRoot("darwin-universal")}/libcua_driver_sdk.dylib`,
    sha256:
      "sha256:11e067fc26f8aee0a018615a1a31aff63f8c4b95d9b00741b1004bdeb521b5f3",
    bytes: 43_804_000,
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
      "sha256:ac09794477f5367237c90deafb40c64357fb1dc58cf356a75abad66ec5802546",
    bytes: 1_827_440,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/cua-driver`,
    sha256:
      "sha256:9e296f0996c66161cf81fd17ef55050de02f7447de01401c0f4a878d501680df",
    bytes: 33_709_232,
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
      "sha256:41a15379d77d20bfa8b2c08fa826e8994522c7eba4cbf7b0a5b41fc97c4f6eeb",
    bytes: 1_009_344,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/libcua_driver_sdk.so`,
    sha256:
      "sha256:dfb43d2d0c19a78879be085585df13ef2f9ce635de2666808638e7ebaa313131",
    bytes: 28_950_288,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/README.md`,
    sha256:
      "sha256:d103e815bd456130fc13f59b1d1a936fe46638d5bf610b5854c8c9f2a100559f",
    bytes: 10_130,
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
      "sha256:c4d8fd0abbbf9590b8407c5e9269cdac39e73c4dd1d26860e60e79947bfdc78c",
    bytes: 43_381,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-arm64")}/wayland-helper/winrects@cua/metadata.json`,
    sha256:
      "sha256:6714ce491a37d8762511ff2c56fb21ec3948b83a03f211e5356574c85aacbfde",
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
      "sha256:6f4e6ca429c83a14c4ca8354566eb3a0bd8562339167779ef552977b895da574",
    bytes: 2_167_088,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/cua-driver`,
    sha256:
      "sha256:e27a60e854946d242adb176f249929ba142d81dfbfeb434aee0248927b50cd25",
    bytes: 38_317_088,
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
      "sha256:d7fb5d5ad1f53b535cc63c077d22d15d095bc2ed7eb2043446b1bf05be82f431",
    bytes: 972_488,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/libcua_driver_sdk.so`,
    sha256:
      "sha256:fb286d9865f3203d3de2ac3046329350c09ecbe2ebfac775528402c9afcfc8b2",
    bytes: 33_083_976,
    executable: true,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/README.md`,
    sha256:
      "sha256:d103e815bd456130fc13f59b1d1a936fe46638d5bf610b5854c8c9f2a100559f",
    bytes: 10_130,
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
      "sha256:c4d8fd0abbbf9590b8407c5e9269cdac39e73c4dd1d26860e60e79947bfdc78c",
    bytes: 43_381,
    executable: false,
  },
  {
    path: `${releaseRoot("linux-x86_64")}/wayland-helper/winrects@cua/metadata.json`,
    sha256:
      "sha256:6714ce491a37d8762511ff2c56fb21ec3948b83a03f211e5356574c85aacbfde",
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
      "sha256:fddbfc2f633e6d9309bc75ef7fd4211368f4ca732cf0dcaccd5c4d5e49b0551c",
    archiveBytes: 72_058_280,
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
          "sha256:69f97bf0417e0582787928892cdae0ceeda098bf2dd12b77992c04bf12e93c9b",
        archiveBytes: 28_844_471,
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
          "sha256:9c230aceef1a27315c631ff93f22dfabf74ba2c063a64df6306bf0d037d35c34",
        archiveBytes: 30_949_076,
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

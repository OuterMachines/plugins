export const APPLE_VIRTUALIZATION_PROVIDER_ID = "place-apple-virtualization"

export const APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT =
  "sha256:72bf93017638363e60e22f6c3e5edfc1567174a2671bc1ae7b9f1c1bc4075558"

export const APPLE_VIRTUALIZATION_RUNTIME_PACK_ID =
  "outer.apple-virtualization.linux"

export const APPLE_MACOS_PROVIDER_ID = "place-apple-macos"

export const APPLE_MACOS_DRIVER_FINGERPRINT =
  "sha256:9a654a4c2919b96d6d25bbcef83db138c1581c5549fdabf086452863f2b0b62b"

export const APPLE_MACOS_RUNTIME_PACK_ID = "outer.apple-virtualization.macos"

export type AppleVirtualizationIdentity = {
  readonly guestPlatform: "linux" | "macos"
  readonly providerId: string
  readonly driverFingerprint: string
  readonly runtimePackId: string
  readonly parkedFolder: string
}

export const appleVirtualizationLinuxIdentity: AppleVirtualizationIdentity = {
  guestPlatform: "linux",
  providerId: APPLE_VIRTUALIZATION_PROVIDER_ID,
  driverFingerprint: APPLE_VIRTUALIZATION_DRIVER_FINGERPRINT,
  runtimePackId: APPLE_VIRTUALIZATION_RUNTIME_PACK_ID,
  parkedFolder: "apple-virtualization",
}

export const appleVirtualizationMacosIdentity: AppleVirtualizationIdentity = {
  guestPlatform: "macos",
  providerId: APPLE_MACOS_PROVIDER_ID,
  driverFingerprint: APPLE_MACOS_DRIVER_FINGERPRINT,
  runtimePackId: APPLE_MACOS_RUNTIME_PACK_ID,
  parkedFolder: "apple-macos",
}

export const appleVirtualizationIdentityOfProvider = (providerId: string) =>
  providerId === APPLE_MACOS_PROVIDER_ID
    ? appleVirtualizationMacosIdentity
    : appleVirtualizationLinuxIdentity

export const appleVirtualizationIdentityFor = (
  guestPlatform: AppleVirtualizationIdentity["guestPlatform"],
) =>
  guestPlatform === "macos"
    ? appleVirtualizationMacosIdentity
    : appleVirtualizationLinuxIdentity

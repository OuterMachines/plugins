import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  APPLE_MACOS_DRIVER_FINGERPRINT,
  APPLE_MACOS_PROVIDER_ID,
  APPLE_MACOS_RUNTIME_PACK_ID,
  appleVirtualizationMacosIdentity,
} from "@outer/plugin-place-apple-virtualization/shared/driver"
import {
  appleVirtualizationPlaceLayerFor,
  resolveAppleVirtualizationProviderState,
} from "@outer/plugin-place-apple-virtualization/shared/provider"
import {
  APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
  APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
} from "@outer/plugin-place-apple-virtualization/shared/runtime-pack"
import {
  PLACE_DRIVER_PROTOCOL_ID,
  PLACE_DRIVER_PROTOCOL_VERSION,
  vmBaseToolsMacosVmSetup,
} from "@outer/services/place"
import { PlaceProtocol } from "@outer/services/protocols"
import { appleVirtualizationMacosPlace } from "@outer/plugin-place-apple-virtualization/shared/capability-report"
import { appleVirtualizationMacosGuestProfile } from "@outermachines/visor/apple/guest-profiles"
import { APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET } from "@outer/plugin-place-apple-virtualization/shared/guest-runtime-packs"
import { APPLE_STANDING_VMS_PER_SPACE } from "@outer/plugin-place-apple-virtualization/shared/standing-place"
import { appleMacosToolsRequirement } from "#apple-macos/tools-pack"

const APPLE_MACOS_DESKTOP_PROMPT = [
  "## The macOS VM's desktop",
  "",
  'Shell commands run as root outside the desktop session (`screencapture` alone fails). Prefix desktop commands with `outer-desktop <program> [args...]` (runs in cwd with Task env), e.g. `outer-desktop screencapture -x "$TMPDIR/shot.png"` or `outer-desktop open -a Safari <url>`; drive apps with Computer Use (AppleScript blocks on consent). Record with `outer-desktop ffmpeg -f avfoundation -i \'Capture screen 0:none\' -t <sec> -pix_fmt yuv420p "$TMPDIR/<name>.mp4"` (`kill -INT` and wait if backgrounded; never SIGKILL) and send `temporary/<name>.mp4`; `screencapture -v` and Cua `record_video` do not work.',
].join("\n")

const APPLE_MACOS_DESKTOP_ELSEWHERE_PROMPT =
  "macOS VM desktop (`outer-desktop`, Computer Use) runs inside macOS VM places."

const appleMacosPlace = Provider.make({
  id: APPLE_MACOS_PROVIDER_ID,
  scope: "user",
  displayName: "Apple macOS VM",
  description: "Runs macOS places on eligible Apple-silicon hosts.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "place",
      providerId: APPLE_MACOS_PROVIDER_ID,
      trust: "verified_host_extension",
      validatorFingerprint: APPLE_MACOS_DRIVER_FINGERPRINT,
      displayName: "Apple macOS VM",
      serviceId: APPLE_MACOS_PROVIDER_ID,
      description: "Runs Tasks in macOS VMs on this Mac.",
      protocol: PlaceProtocol.ref,
    },
  ],
  resolveState: resolveAppleVirtualizationProviderState,
  createRuntimeLayer: appleVirtualizationPlaceLayerFor(
    appleVirtualizationMacosIdentity,
  ),
})

export default definePlugin({
  id: APPLE_MACOS_PROVIDER_ID,
  name: "Apple macOS VM",
  description:
    "Runs macOS VMs on this Mac, using Apple's software under Apple's terms. Setup downloads macOS and Apple's Command Line Tools from Apple and installs them in the VM's image, with Node, Bun, ripgrep, Homebrew, ffmpeg and xz. The terms: https://www.apple.com/legal/sla/",
  tags: ["apple-silicon", "execution", "macos", "virtualization", "vm"],
  image: "./assets/apple.png",
  enabledByDefault: false,
  computerSetup: {
    summary:
      "Keeps the macOS VM template and macOS's restore image on this Mac, so Spaces can run their Tasks in macOS VMs here.",
    newComputers: "asked",
    bytes: 57_000_000_000,
    mac: { processors: ["arm64"] },
  },
  runtimePacks: [
    {
      packId: APPLE_MACOS_RUNTIME_PACK_ID,
      versionRange: APPLE_MACOS_RUNTIME_PACK_VERSION_RANGE,
      entrypoint: APPLE_VIRTUALIZATION_RUNTIME_PACK_ENTRYPOINT,
    },
    appleMacosToolsRequirement,
  ],
  promptSections: {
    desktop: {
      content: APPLE_MACOS_DESKTOP_PROMPT,
      place: {
        targets: ["darwin-arm64", "darwin-x64"],
        confinement: ["vm_confined"],
        needs: ["screen"],
      },
      elsewhere: APPLE_MACOS_DESKTOP_ELSEWHERE_PROMPT,
    },
  },
  vmSetup: vmBaseToolsMacosVmSetup,
  providers: [appleMacosPlace],
  placeDrivers: [
    {
      providerId: APPLE_MACOS_PROVIDER_ID,
      validatorFingerprint: APPLE_MACOS_DRIVER_FINGERPRINT,
      module: "dist/place-driver.mjs",
      exportName: "appleMacosPlaceDriver",
      protocol: {
        id: PLACE_DRIVER_PROTOCOL_ID,
        version: PLACE_DRIVER_PROTOCOL_VERSION,
        range: `^${PLACE_DRIVER_PROTOCOL_VERSION}`,
      },
      guestPlatform: "macos",
      runtimeTarget: APPLE_VIRTUALIZATION_MACOS_GUEST_RUNTIME_TARGET,
      accepts: {
        profileIds: [appleVirtualizationMacosGuestProfile.profileId],
        requirement: "kernel_local",
      },
      execEgress: "brokered",
      vmSetup: { setupEgress: "brokered" },
      standing: { maximum: APPLE_STANDING_VMS_PER_SPACE },
      places: [
        {
          place: appleVirtualizationMacosPlace,
          readinessChanges: true,
          localBuild: { tools: appleMacosToolsRequirement },
        },
      ],
    },
  ],
})

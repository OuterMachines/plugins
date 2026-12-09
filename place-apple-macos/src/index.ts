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
  "A Task's shell in this Space's macOS VM runs as root outside the VM's desktop, so a command there cannot see the screen or reach its apps: `screencapture` answers \"could not create image from display\". `outer-desktop <program> [arguments...]` runs a program on the desktop as its logged-in user, in the current folder with the Task's variables and empty input, and passes on its output and exit status; the program may write in the current folder and in the Task folders its arguments name. Use it for `outer-desktop screencapture -x \"$TMPDIR/shot.png\"` or `outer-desktop open -a Safari <address>`; AppleScript that controls another app waits on a consent prompt no one can answer, so drive apps with Computer Use's tools. Record the screen with `outer-desktop ffmpeg -f avfoundation -i 'Capture screen 0:none' -t <seconds> -pix_fmt yuv420p \"$TMPDIR/<name>.mp4\"` and send it with send_message as `temporary/<name>.mp4`; if started in the background, send `kill -INT` to the ffmpeg process itself and wait for it to exit before reading or sending the file (never SIGKILL it mid-write). `screencapture -v` and Cua's `record_video` do not work in the VM.",
].join("\n")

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
  promptSections: { desktop: APPLE_MACOS_DESKTOP_PROMPT },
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

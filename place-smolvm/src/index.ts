import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  PLACE_DRIVER_PROTOCOL_ID,
  PLACE_DRIVER_PROTOCOL_VERSION,
  PlaceProvider,
  PlaceCapabilityReportSchema,
  VM_BASE_TOOLS,
  vmBaseToolsGuestInstallScript,
} from "@outer/services/place"
import { PlaceProtocol } from "@outer/services/protocols"
import { Effect, Layer, Schema } from "effect"
import {
  providerId,
  profileId,
  fingerprint,
  declaration,
  unavailable,
} from "#smolvm/identity"

const description =
  "Run Tasks in private Linux microVMs on Apple silicon or Linux with KVM. First use downloads SmolVM and Ubuntu."
const provider = Provider.make({
  id: providerId,
  scope: "user",
  displayName: "SmolVM",
  description,
  enabledByDefault: true,
  spaceImport: false,
  createRuntimeLayer: (context: {
    readonly hostControl?: Pick<
      import("@outer/authoring").PluginHostControl,
      "place"
    >
  }) =>
    Layer.succeed(
      PlaceProvider,
      PlaceProvider.of({
        capabilities: Effect.gen(function* () {
          const inspect = context.hostControl?.place?.inspectProvider
          if (!inspect)
            return yield* Effect.fail(
              unavailable("SmolVM needs the computer's Place driver."),
            )
          const report = yield* Effect.tryPromise({
            try: () => inspect({ providerId }),
            catch: (cause) => unavailable("SmolVM inspection failed.", cause),
          })
          return yield* Schema.decodeUnknownEffect(PlaceCapabilityReportSchema)(
            report,
          ).pipe(
            Effect.mapError((cause) =>
              unavailable("Invalid SmolVM report.", cause),
            ),
          )
        }),
      }),
    ),
  capabilities: [
    {
      type: "place",
      providerId,
      trust: "verified_host_extension",
      validatorFingerprint: fingerprint,
      displayName: "SmolVM",
      serviceId: providerId,
      description,
      protocol: PlaceProtocol.ref,
    },
  ],
})

export default definePlugin({
  id: providerId,
  name: "SmolVM",
  description,
  tags: ["execution", "microvm", "linux"],
  image: "./assets/smolvm.svg",
  enabledByDefault: false,
  providers: [provider],
  vmSetup: {
    sections: [
      {
        sectionId: "base-tools",
        runsIn: "own-vms",
        script: vmBaseToolsGuestInstallScript,
        tools: VM_BASE_TOOLS,
      },
    ],
  },
  placeDrivers: [
    {
      providerId,
      validatorFingerprint: fingerprint,
      module: "dist/place-driver.mjs",
      exportName: "smolvmPlaceDriver",
      protocol: {
        id: PLACE_DRIVER_PROTOCOL_ID,
        version: PLACE_DRIVER_PROTOCOL_VERSION,
        range: "^1.1.0",
      },
      guestPlatform: "linux",
      runtimeTarget: {
        platform: "linux",
        architecture: "host",
        compatibilityTier: "native",
      },
      accepts: { profileIds: [profileId], requirement: "kernel_local" },
      execEgress: "brokered",
      vmSetup: { setupEgress: "brokered" },
      places: [{ place: declaration("x64") }],
    },
  ],
})

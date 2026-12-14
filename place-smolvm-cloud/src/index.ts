import {
  SMOLVM_CLOUD_BASE_URL_SETTING,
  SmolVmCloudUserSettingsSchema,
  smolvmCloudAccountAdapters,
  smolvmCloudAccounts,
  smolvmCloudAccountsDeclaration,
} from "#smolvm-cloud/accounts"
import {
  SMOLVM_CLOUD_ACCOUNT_KIND,
  SMOLVM_CLOUD_DEFAULT_BASE_URL,
  SMOLVM_CLOUD_FINGERPRINT,
  SMOLVM_CLOUD_PLUGIN_ID,
  SMOLVM_CLOUD_PROFILE_ID,
  SMOLVM_CLOUD_PROVIDER_ID,
  hostArchitecture,
  smolvmCloudPlaceDeclaration,
  unavailable,
} from "#smolvm-cloud/identity"
import type { PluginHostControl } from "@outer/authoring"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  PLACE_DRIVER_PROTOCOL_ID,
  PLACE_DRIVER_PROTOCOL_VERSION,
  PlaceCapabilityReportSchema,
  PlaceProvider,
} from "@outer/services/place"
import { PlaceProtocol } from "@outer/services/protocols"
import { Effect, Layer, Schema } from "effect"

const architecture = hostArchitecture()
const providerDescription =
  "Isolated Linux microVMs in Smol Machines Cloud with copy-on-write branching and brokered egress."

const smolvmCloudPlaceProvider = Provider.make({
  id: SMOLVM_CLOUD_PROVIDER_ID,
  scope: "user",
  displayName: "Smol Machines Cloud",
  description: providerDescription,
  enabledByDefault: true,
  spaceImport: false,
  createRuntimeLayer: (context: {
    readonly hostControl?: Pick<PluginHostControl, "place">
  }) =>
    Layer.succeed(
      PlaceProvider,
      PlaceProvider.of({
        capabilities: Effect.gen(function* () {
          const inspect = context.hostControl?.place?.inspectProvider
          if (!inspect) {
            return yield* Effect.fail(
              unavailable(
                "Smol Machines Cloud needs the computer's Place driver.",
              ),
            )
          }
          const report = yield* Effect.tryPromise({
            try: () => inspect({ providerId: SMOLVM_CLOUD_PROVIDER_ID }),
            catch: (cause) =>
              unavailable("Smol Machines Cloud inspection failed.", cause),
          })
          return yield* Schema.decodeUnknownEffect(PlaceCapabilityReportSchema)(
            report,
          ).pipe(
            Effect.mapError((cause) =>
              unavailable(
                "Invalid Smol Machines Cloud capability report.",
                cause,
              ),
            ),
          )
        }),
      }),
    ),
  capabilities: [
    {
      type: "place",
      providerId: SMOLVM_CLOUD_PROVIDER_ID,
      trust: "verified_host_extension",
      validatorFingerprint: SMOLVM_CLOUD_FINGERPRINT,
      displayName: "Smol Machines Cloud",
      serviceId: SMOLVM_CLOUD_PROVIDER_ID,
      description: providerDescription,
      protocol: PlaceProtocol.ref,
    },
  ],
})

export default definePlugin({
  id: SMOLVM_CLOUD_PLUGIN_ID,
  name: "Smol Machines Cloud",
  description:
    "Run Tasks in isolated cloud microVMs on Smol Machines with instant copy-on-write branching and brokered egress.",
  tags: ["places", "cloud", "vm", "microvm", "sandbox", "smolvm"],
  image: "./assets/smolvm-cloud.svg",
  enabledByDefault: false,
  accounts: smolvmCloudAccountsDeclaration,
  credentialOperationAdapters: smolvmCloudAccountAdapters,
  setup: {
    label: "Add your Smol Machines key",
    description:
      "Paste your Smol Machines Cloud API key (smk_...) so Outer can launch and branch cloud microVMs.",
    account: SMOLVM_CLOUD_ACCOUNT_KIND,
  },
  settings: {
    user: {
      schema: SmolVmCloudUserSettingsSchema,
      form: {
        fields: [
          {
            type: "text",
            key: SMOLVM_CLOUD_BASE_URL_SETTING,
            scope: "account",
            label: "API URL",
            placeholder: SMOLVM_CLOUD_DEFAULT_BASE_URL,
            description:
              "Leave this empty unless you point Outer at a custom Smol Machines Cloud control plane URL.",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: SMOLVM_CLOUD_PLUGIN_ID,
      },
    },
  },
  providers: [smolvmCloudAccounts, smolvmCloudPlaceProvider],
  placeDrivers: [
    {
      providerId: SMOLVM_CLOUD_PROVIDER_ID,
      validatorFingerprint: SMOLVM_CLOUD_FINGERPRINT,
      module: "dist/place-driver.mjs",
      exportName: "smolvmCloudPlaceDriver",
      account: SMOLVM_CLOUD_ACCOUNT_KIND,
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
      accepts: {
        profileIds: [SMOLVM_CLOUD_PROFILE_ID],
        requirement: "kernel_local",
      },
      execEgress: "brokered",
      vmSetup: { setupEgress: "brokered" },
      samples: true,
      places: [
        {
          place: smolvmCloudPlaceDeclaration(architecture),
          credential: {
            providerId: SMOLVM_CLOUD_PLUGIN_ID,
            label: "Smol Machines API key",
          },
        },
      ],
    },
  ],
})

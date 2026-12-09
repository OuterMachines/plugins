import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  AGENT_DEVICE_ENTRYPOINT,
  AGENT_DEVICE_PACK_ID,
  agentDevicePackProvision,
  agentDeviceRuntimePack,
  SIMULATOR_PLUGIN_ID,
  SIMULATOR_SERVER_ID,
} from "#simulator/agent-device-pack"
import {
  simulatorFiles,
  simulatorReads,
  simulatorTools,
} from "#simulator/tools"
import { Schema } from "effect"

const placeServer = { entry: "src/place-server.ts" } as const

const SimulatorSettingsSchema = Schema.Struct({
  places: Schema.optional(Schema.Array(Schema.String)),
})

export default definePlugin({
  id: SIMULATOR_PLUGIN_ID,
  displayName: "iOS Simulator",
  description:
    "The iOS simulators Xcode has on your Mac as places your agents can work in: open an app, read the screen, tap, type, take screenshots and record video, with no Simulator window. Attach a simulator to a Space from here.",
  image: "./assets/simulator.svg",
  tags: ["simulator", "ios", "places"],
  enabledByDefault: false,
  runtimePacks: [agentDeviceRuntimePack],
  runtimePackProvisions: [agentDevicePackProvision],
  settings: {
    user: {
      schema: SimulatorSettingsSchema,
      form: {
        fields: [
          {
            type: "string_array",
            key: "places",
            scope: "space",
            label: "Simulators",
            description:
              "The simulators this Space's agents may use, each by its place name and the computer it is on after @, such as simulator-iphone-17-pro-1a2b3c4d@<computer>. None are attached until you add one.",
            placeholder: "simulator-iphone-17-pro-1a2b3c4d",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: SIMULATOR_PLUGIN_ID,
      },
    },
  },
  providers: [
    Provider.make({
      id: "simulator",
      displayName: "iOS Simulator",
      description:
        "Tools that drive an iOS simulator on the Mac it runs on, headless, through agent-device.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: SIMULATOR_SERVER_ID,
          name: "iOS Simulator",
          transport: "in_gateway",
          targets: {
            "darwin-arm64": placeServer,
            "darwin-x64": placeServer,
          },
          tools: simulatorTools,
          appPlace: {
            kind: "simulator",
            program: {
              packId: AGENT_DEVICE_PACK_ID,
              entrypoint: AGENT_DEVICE_ENTRYPOINT,
            },
            reads: [...simulatorReads],
            files: [...simulatorFiles],
            asks: false,
            wakes: true,
            pairs: false,
          },
        },
      ],
    }),
  ],
})

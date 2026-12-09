import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  BROWSE_PLUGIN_ID,
  BROWSE_SERVER_ID,
  RELAY_ENTRYPOINT,
  RELAY_PACK_ID,
  relayPackProvision,
  relayRuntimePack,
} from "#browse/relay-pack"
import { browseReads, browseTools } from "#browse/tools"
import { Schema } from "effect"

const placeServer = { entry: "src/place-server.ts" } as const

const BrowseSettingsSchema = Schema.Struct({
  places: Schema.optional(Schema.Array(Schema.String)),
  allowedSites: Schema.optional(Schema.Array(Schema.String)),
  readOnly: Schema.optional(Schema.Boolean),
  permission: Schema.optional(Schema.Literals(["ask", "allow"])),
  extensionIds: Schema.optional(Schema.Array(Schema.String)),
})

export default definePlugin({
  id: BROWSE_PLUGIN_ID,
  displayName: "Browse",
  description:
    "Your own Chrome, Arc, Brave or Chromium as a place your agents can work in, with your tabs and sign-ins, through Browse's extension. Pair a browser here, then attach it to a Space.",
  image: "./assets/browse.svg",
  tags: ["browser", "places"],
  enabledByDefault: false,
  runtimePacks: [relayRuntimePack],
  runtimePackProvisions: [relayPackProvision],
  settings: {
    user: {
      schema: BrowseSettingsSchema,
      form: {
        fields: [
          {
            type: "string_array",
            key: "places",
            scope: "space",
            label: "Browsers",
            description:
              "The paired browsers this Space's agents may use, each by its place name and the computer it is on after @, such as browser-chrome-macbook@<computer>; a name with no computer is a browser on the computer the Task thinks on. None are attached until you add one.",
            placeholder: "browser-chrome-macbook",
          },
          {
            type: "string_array",
            key: "allowedSites",
            scope: "space",
            label: "Allowed sites",
            description:
              "The sites agents may open, such as example.com or *.example.com. Empty allows every site.",
            placeholder: "example.com",
          },
          {
            type: "switch",
            key: "readOnly",
            scope: "space",
            label: "Only look",
            description:
              "Agents may read pages and take screenshots but not click, type, fill or submit.",
            defaultValue: false,
          },
          {
            type: "select",
            key: "permission",
            scope: "space",
            label: "Acting",
            description:
              "Ask first shows a card naming the browser and the site before every click, typing, form or script; reading pages never asks.",
            options: [
              { label: "Ask first", value: "ask" },
              { label: "Act without asking", value: "allow" },
            ],
            defaultValue: "ask",
          },
          {
            type: "string_array",
            key: "extensionIds",
            label: "Unpacked extension ids",
            description:
              "Ids of unpacked or development builds of the Browse extension this computer's relay also accepts. The store extension is always accepted.",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: BROWSE_PLUGIN_ID,
      },
    },
  },
  providers: [
    Provider.make({
      id: "browse",
      displayName: "Browse",
      description:
        "Browse's tools, acting in the person's own browser on the computer it is paired with.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: BROWSE_SERVER_ID,
          name: "Browse",
          transport: "in_gateway",
          targets: {
            "darwin-arm64": placeServer,
            "darwin-x64": placeServer,
            "linux-arm64-glibc": placeServer,
            "linux-x64-glibc": placeServer,
          },
          tools: browseTools,
          review: "reuse",
          appPlace: {
            kind: "browser",
            program: { packId: RELAY_PACK_ID, entrypoint: RELAY_ENTRYPOINT },
            reads: [...browseReads],
            handoff: "handoff",
            files: [
              "screenshot",
              "screenshot_diff",
              "recording",
              "demonstrate",
            ],
          },
        },
      ],
    }),
  ],
})

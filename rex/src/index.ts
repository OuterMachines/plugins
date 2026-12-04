import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  REX_HAND_OVER_TOOL,
  REX_PLUGIN_ID,
  REX_SERVER_ID,
  rexReads,
  rexTools,
} from "#rex/tools"
import { Schema } from "effect"

const placeServer = { entry: "src/place-server.ts" } as const

const RexSettingsSchema = Schema.Struct({
  places: Schema.optional(Schema.Array(Schema.String)),
  readOnly: Schema.optional(Schema.Boolean),
  permission: Schema.optional(Schema.Literals(["ask", "allow"])),
})

export default definePlugin({
  id: REX_PLUGIN_ID,
  displayName: "Rex",
  description:
    "Rex, the terminal multiplexer, on your computer as a place your agents can work in: they open tabs and panes in a Rex session of each Task's own, read their screens, type into them and wait on them, while you watch and type along in Rex on your Mac or phone. Rex must be installed and its server running; Outer never starts it. What protects you is the Space's Acting setting: with Ask first every command that acts shows you its card, with the whole command, before it runs; with Act without asking an agent can do anything you could do in Rex, since a program it starts there can run rex itself. Outer also refuses commands it cannot read for sure, but that only guards against a confused agent.",
  image: "./assets/rex.png",
  tags: ["terminal", "places"],
  enabledByDefault: false,
  settings: {
    user: {
      schema: RexSettingsSchema,
      form: {
        fields: [
          {
            type: "string_array",
            key: "places",
            scope: "space",
            label: "Rex servers",
            description:
              "The Rex servers this Space's agents may use: rex for the one on the computer the Task thinks on, or rex@<computer> for another of your computers. None are attached until you add one.",
            placeholder: "rex",
          },
          {
            type: "switch",
            key: "readOnly",
            scope: "space",
            label: "Only look",
            description:
              "Agents may list sessions and read terminals but not open, type into or close any.",
            defaultValue: false,
          },
          {
            type: "select",
            key: "permission",
            scope: "space",
            label: "Acting",
            description:
              "This is what protects you: Act without asking lets an agent do anything you could do in Rex. Ask first shows a card with what an agent will do and the whole command before anything acts; looking never asks.",
            options: [
              { label: "Ask first", value: "ask" },
              { label: "Act without asking", value: "allow" },
            ],
            defaultValue: "ask",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: REX_PLUGIN_ID,
      },
    },
  },
  providers: [
    Provider.make({
      id: "rex",
      displayName: "Rex",
      description:
        "The rex command, run against the Rex server of the computer the place is on, in each Task's own Rex session.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: REX_SERVER_ID,
          name: "Rex",
          transport: "in_gateway",
          targets: {
            "darwin-arm64": placeServer,
            "darwin-x64": placeServer,
            "linux-arm64-glibc": placeServer,
            "linux-x64-glibc": placeServer,
          },
          tools: rexTools,
          appPlace: {
            kind: "Rex server",
            reads: [...rexReads],
            handoff: REX_HAND_OVER_TOOL,
            pairs: false,
            fillsLogins: false,
            describes: true,
          },
        },
        { type: "skill" as const, id: "rex", enabled: true },
      ],
    }),
  ],
})

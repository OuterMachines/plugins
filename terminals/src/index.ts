import { definePlugin, Provider } from "@outer/authoring/plugin"
import engineProvision from "#terminals-packs/ghostty-vt.json"
import {
  DESCRIBED_TOOLS,
  LIST_TOOL,
  OPEN_TOOL,
  READ_TOOL,
} from "@outermachines/terminals/tools"
import {
  TERMINALS_PLUGIN_ID,
  TERMINALS_SERVER_ID,
  terminalTools,
} from "#outer-terminals/tools"
import { validateRuntimePackProvision } from "@outer/services/runtime-executable"
import { terminalsVmSetup } from "#outer-terminals/vm-setup"
import { Effect, Schema } from "effect"

const placeServer = { entry: "src/place-server.ts" } as const

const engine = Effect.runSync(validateRuntimePackProvision(engineProvision))

export default definePlugin({
  id: TERMINALS_PLUGIN_ID,
  displayName: "Terminals",
  description:
    "Real terminals in every place: agents open shells there, read their screens, type into them and wait on them, judged by each place's permission choice like any command or tool call. Attach to any of them from your own terminal app with outer terminal attach.",
  image: "./assets/terminals.svg",
  tags: ["terminal", "places"],
  enabledByDefault: true,
  runtimePacks: [
    {
      packId: engine.packId,
      versionRange: `^${engine.version}`,
      entrypoint: "ghostty-vt",
    },
  ],
  runtimePackProvisions: [engine],
  vmSetup: terminalsVmSetup(engine),
  settings: {
    user: {
      schema: Schema.Struct({
        yourShellIn: Schema.optional(Schema.Array(Schema.String)),
      }),
      form: {
        fields: [
          {
            type: "places",
            scope: "space",
            key: "yourShellIn",
            label: "Your shell in these places",
            defaultValue: [],
            description:
              "Places where agent terminals use your login shell instead of Outer's prompt. Outer cannot read that shell, so every send to it is asked about or fully reviewed.",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: TERMINALS_PLUGIN_ID,
      },
    },
  },
  providers: [
    Provider.make({
      id: "terminals",
      displayName: "Terminals",
      description:
        "Open, read, type into, wait on and close terminals in a place.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: TERMINALS_SERVER_ID,
          name: "Terminals",
          transport: "stdio",
          targets: {
            "darwin-arm64": placeServer,
            "darwin-x64": placeServer,
            "linux-arm64-glibc": placeServer,
            "linux-x64-glibc": placeServer,
          },
          tools: terminalTools.map((tool) =>
            tool.name === READ_TOOL
              ? {
                  ...tool,
                  execution: {
                    mode: "pinned",
                    residency: "fleet",
                    network: "inherit",
                    effects: "read_only",
                    retry: "idempotent",
                  },
                }
              : tool,
          ),
          needs: ["commands"],
          serves: "task",
          review: "reuse",
          describes: [...DESCRIBED_TOOLS],
          wake: LIST_TOOL,
          handles: {
            scope: "place",
            argument: "terminal",
            list: LIST_TOOL,
            sharing: "exclusive",
            inherit: "none",
            releaseOn: "attempt_stop",
          },
          commands: [
            {
              command: "terminal",
              description:
                "List, open, attach to and close terminals in your Spaces' places: outer terminal ls lists every Space's terminals, or one Space's with --space; open [--place <place>] [--label <label>] [--folder <folder>] [-- <command>]; attach <id or label> [--takeover] watches until your first keystroke, which takes the keyboard (--takeover takes it at once), and Ctrl-] detaches; close <id or label>.",
              tools: [{ verb: "open", tool: OPEN_TOOL, rest: "command" }],
              list: "ls",
            },
          ],
        },
        { type: "skill" as const, id: "terminals", enabled: true },
      ],
    }),
  ],
})

import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  GOAL_HANDLE_KIND,
  GOAL_LIST_TOOL,
  GOAL_TOOLS,
  GOALS_PLUGIN_ID,
  GOALS_SERVER_ID,
  GOALS_PAGES_PATH,
  GOALS_VIEW_PATH,
} from "#goals/tools"

const goalsServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: GOALS_PLUGIN_ID,
  displayName: "Goals",
  description:
    "A standing Task owns one measurable outcome: it tracks a metric from a baseline toward a target and starts the work that moves it.",
  image: "./assets/icon.svg",
  tags: ["goals", "outcomes", "handles"],
  enabledByDefault: true,
  spaceView: {
    path: GOALS_VIEW_PATH,
    pages: GOALS_PAGES_PATH,
    label: "Goals",
    icon: "goal",
    description: "Measured outcomes this Space is working toward.",
  },
  providers: [
    Provider.make({
      id: "goals",
      displayName: "Goals",
      description:
        "Track a goal, record its readings, set its target and end it.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: GOALS_SERVER_ID,
          name: "Goals",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": goalsServer,
            "darwin-x64": goalsServer,
            "linux-arm64-glibc": goalsServer,
            "linux-x64-glibc": goalsServer,
          },
          tools: [...GOAL_TOOLS],
          handles: {
            scope: "gateway",
            routing: "origin",
            kind: GOAL_HANDLE_KIND,
            argument: "goal",
            list: GOAL_LIST_TOOL,
            sharing: "subtree",
            inherit: "children",
            releaseOn: "task_end",
            destroyWhen: "owner_ended",
            blocksSettle: false,
            notify: ["trailer"],
            initialContext: true,
          },
          commands: [
            {
              command: "goal",
              description: "List this Space's goals: outer goal ls [--all].",
              list: "ls",
            },
          ],
        },
        { type: "skill" as const, id: "goal", enabled: true },
      ],
    }),
  ],
})

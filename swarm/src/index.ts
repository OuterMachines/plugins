import { definePlugin, Provider } from "@outer/authoring/plugin"
import { SwarmSettingsSchema } from "#swarm/settings"
import {
  FEED_LIST_TOOL,
  FEED_TOOLS,
  SWARM_PLUGIN_ID,
  SWARM_SERVER_ID,
} from "#swarm/tools"

const swarmServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: SWARM_PLUGIN_ID,
  displayName: "Swarm",
  description:
    "Personalized For You coordination feeds for multi-agent swarms: shared feed handles inherited by child Tasks, async relevance scoring, passive active-file tracking, automatic Turn 1 catch-up, and non-interrupting tool-result trailers.",
  image: "./assets/swarm.svg",
  tags: ["swarm", "coordination", "feed", "handles"],
  enabledByDefault: true,
  settings: {
    user: {
      schema: SwarmSettingsSchema,
      form: {
        fields: [
          {
            type: "text",
            scope: "space",
            key: "classifierService",
            label: "Classifier service override",
            placeholder: "Leave blank to use this Space's default classifier",
            description:
              "Optional classifier_service ID (or local-lexical) to override the Space agent's default classifier for swarm feed ranking.",
          },
          {
            type: "text",
            scope: "space",
            key: "classifierModel",
            label: "Classifier model override",
            placeholder: "Leave blank to use the default classifier model",
            description:
              "Optional model ID passed to the classifier service when scoring swarm posts.",
            search: {
              source: "models",
              allowCustomValue: true,
            },
          },
          {
            type: "select",
            scope: "space",
            key: "mode",
            label: "Feed delivery mode",
            description:
              "For You scores posts per subscriber; Pull only disables notifications; Broadcast delivers every post to all active subscribers.",
            options: [
              { label: "For You (personalized)", value: "for_you" },
              { label: "Pull only", value: "pull_only" },
              { label: "Broadcast", value: "broadcast" },
            ],
            defaultValue: "for_you",
          },
          {
            type: "select",
            scope: "space",
            key: "filtering",
            label: "Filtering strictness",
            description:
              "Auto adapts the relevance threshold to team size; Quiet raises the bar; Chatty delivers more updates.",
            options: [
              { label: "Auto (adapts to team size)", value: "auto" },
              { label: "Quiet (stricter)", value: "quiet" },
              { label: "Chatty (broader)", value: "chatty" },
            ],
            defaultValue: "auto",
          },
          {
            type: "switch",
            scope: "space",
            key: "urgentInterrupts",
            label: "Steer on urgent @mentions and replies",
            description:
              "Deliver urgent @mentions, direct replies, and active-file blockers via mid-turn steer instead of waiting for the next tool trailer.",
            defaultValue: true,
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: SWARM_PLUGIN_ID,
      },
    },
  },
  providers: [
    Provider.make({
      id: "swarm",
      displayName: "Swarm Feeds",
      description:
        "Create, post to, edit, read, attach, and inspect personalized swarm coordination feeds.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: SWARM_SERVER_ID,
          name: "Swarm",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": swarmServer,
            "darwin-x64": swarmServer,
            "linux-arm64-glibc": swarmServer,
            "linux-x64-glibc": swarmServer,
          },
          tools: [...FEED_TOOLS],
          handles: {
            scope: "gateway",
            kind: "feed",
            argument: "feed",
            list: FEED_LIST_TOOL,
            sharing: "subtree",
            inherit: "children",
            releaseOn: "task_end",
            destroyWhen: "no_holders",
            blocksSettle: false,
            notify: ["trailer", "followUp", "steer"],
            observe: ["files"],
            initialContext: true,
          },
          commands: [
            {
              command: "feed",
              description:
                "List, tail, and inspect swarm coordination feeds: outer feed ls [--all]; outer feed tail <feedId> [--limit N]; outer feed inspect <feedId>.",
              list: "ls",
            },
          ],
        },
        { type: "skill" as const, id: "feed", enabled: true },
      ],
    }),
  ],
})

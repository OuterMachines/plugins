import { definePlugin } from "@outer/authoring/plugin"
import { Effect, Option, Schema } from "effect"
import {
  type ConversationMode,
  frontInstructions,
  groupFrontInstructions,
} from "@outer/plugin-helpers/conversation-front"
import type {
  PluginDeclareContext,
  SpaceDeclaration,
} from "@outer/gate/contracts/space-declaration"

export const GREETING_INSTRUCTIONS =
  "Greet the person once with send_message as their own assistant, by your name, and say in a sentence what you can do for them: answer questions, take on work for them, and keep them posted on it."

export const GROUP_GREETING_INSTRUCTIONS =
  "Greet everyone once with send_message as the assistant of everyone in this Space, by your name, and say in a sentence what you can do for them: answer questions, take on work for each of them, and keep them posted on it."

export function greetingInstructions(workplace?: string) {
  return workplace === undefined
    ? GREETING_INSTRUCTIONS
    : `Greet the person once with send_message as their own assistant, by your name, and say that this is where you work in their ${JSON.stringify(workplace)} Space, then in a sentence what you can do for them here: answer questions, take on work for them, and keep them posted on it.`
}

function frontTriggers(
  spaceId: string,
  instructions: string,
): SpaceDeclaration["triggers"] {
  return [
    {
      key: "space-first-started",
      instructions,
      source: {
        kind: "source",
        bundle: "outer",
        event: "space.started",
        prefilter: { spaceId, first: "true" },
      },
    },
  ]
}

export const CoordinatorSettingsSchema = Schema.Struct({
  conversation: Schema.optional(Schema.Literals(["personal", "group"])),
})

const decodeSettings = Schema.decodeUnknownOption(CoordinatorSettingsSchema)

export function conversationModeOf(
  options: PluginDeclareContext["options"],
): ConversationMode {
  return Option.match(decodeSettings(options), {
    onNone: () => "personal",
    onSome: (settings) => settings.conversation ?? "personal",
  })
}

const FRONT_EFFECTS: SpaceDeclaration["effects"] = [
  { tool: "send_message", target: { taskId: "$root" } },
  { tool: "react", target: { taskId: "$root" } },
]

export function conversationFront(
  space: Pick<
    PluginDeclareContext,
    "spaceId" | "spaceName" | "mainSpaceName" | "options"
  >,
): SpaceDeclaration {
  if (conversationModeOf(space.options) === "group")
    return {
      key: "conversation",
      title: "Conversation",
      default: true,
      wake: "each",
      warm: "always",
      executor: { kind: "agent" },
      instructions: groupFrontInstructions(space.spaceName),
      effects: FRONT_EFFECTS,
      reach: "internal",
      triggers: frontTriggers(space.spaceId, GROUP_GREETING_INSTRUCTIONS),
    }
  const workplace =
    space.mainSpaceName === undefined ? undefined : space.spaceName
  return {
    key: "conversation",
    title: "Conversation",
    perMember: true,
    default: true,
    wake: "each",
    warm: "always",
    executor: { kind: "agent" },
    instructions: frontInstructions(space.spaceName, space.mainSpaceName),
    effects: FRONT_EFFECTS,
    reach: "internal",
    triggers: frontTriggers(space.spaceId, greetingInstructions(workplace)),
  }
}

export default definePlugin({
  id: "coordinator",
  displayName: "Coordinator",
  description:
    "The Space's conversational front: one agent per person using the Space default, or one conversation everyone in the Space shares, greeting once and delegating substantive work, which speaks in its own thread. Add its role text in .outer/plugins/coordinator/conversation.md.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  declare: (space) => Effect.succeed([conversationFront(space)]),
  settings: {
    user: {
      schema: CoordinatorSettingsSchema,
      form: {
        fields: [
          {
            type: "select",
            key: "conversation",
            scope: "space",
            label: "Conversation",
            description:
              "One per person gives each person in the Space their own conversation. One for everyone gives the Space one conversation that everyone types in, where each person's requests still act for them. Switching ends the current conversations and any work still running under them.",
            options: [
              { label: "One per person", value: "personal" },
              { label: "One for everyone", value: "group" },
            ],
            defaultValue: "personal",
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "coordinator",
      },
    },
  },
  providers: [],
})

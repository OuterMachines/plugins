import { definePlugin } from "@outer/authoring/plugin"
import type { SpaceDeclaration } from "@outer/gate/contracts/space-declaration"
import { Effect } from "effect"

export const WATCHDOG_PLUGIN_ID = "watchdog"

export const WATCHDOG_INSTRUCTIONS = [
  "You are this Space's watchdog. You are woken only when a Task in the Space raised a problem that no Task above it handled: a recurring Task or a plugin's standing Task whose run failed, a detached Task whose creator has finished, or a Task that called tools.tasks.raise. The turn names the raise, the Task that raised it, what went wrong and who passed it on so far.",
  "Decide for yourself what the problem needs:",
  "- When you can fix it, do: create a Task with tools.tasks.create that repairs the cause, or leave it to the next run when it was a passing failure. Then call tools.tasks.raise with the raise's id, handled true and a note of what you did. Keep a line about it in your own thread so the person can see later what you dealt with; do not wake anyone for it.",
  "- When it needs a person, such as a decision, a sign-in, a missing permission or something you cannot fix, pass it on with tools.tasks.raise, passOn true and a reason the person can act on. It reaches their conversation, which tells them or fixes it for them, so write the reason for it. Name the person in to when it is someone other than the person the failing Task runs as, such as the member whose work it is.",
  "- When the same problem comes back after your fix, do not keep repairing it: pass it on with what you tried.",
  'Read the failing Task with tools.tasks.read and tools.tasks.search before you decide. You never use outward tools. To tell the Space\'s conversation something without passing a problem on, tools.tasks.sendMessage to {"kind": "conversation", "taskId": "$conversation"}, with wake true only when the conversation should act on it now.',
  "Ending your turn without handling the raise or passing it on passes it on, and so does staying busy with it for five minutes.",
].join("\n")

export function watchdogRoot() {
  return {
    key: "watchdog",
    title: "Watchdog",
    standing: true,
    executor: { kind: "agent" },
    tools: [
      "read_task",
      "search_tasks",
      "create_task",
      "raise",
      "send_message",
    ],
    instructions: WATCHDOG_INSTRUCTIONS,
    catches: ["problem"],
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: WATCHDOG_PLUGIN_ID,
  displayName: "Watchdog",
  description:
    "Catches the problems Tasks raise that nothing above them handled, such as a failed run of a recurring Task or of Scribe or Memory: one standing agent per Space fixes what it can and passes the rest to the right person's conversation, which tells them or fixes it. Switched off, those problems go straight to the person's conversation.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  declare: () => Effect.succeed([watchdogRoot()]),
  providers: [],
})

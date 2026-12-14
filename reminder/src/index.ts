import { definePlugin } from "@outer/authoring/plugin"
import type { SpaceDeclaration } from "@outer/gate/contracts/space-declaration"
import { Effect } from "effect"

export const REMINDER_PLUGIN_ID = "reminder"
export const REMINDER_EVERY_MS = 60 * 60 * 1_000
export const REMINDER_ANCHOR_AT = "2026-01-01T00:15:00.000Z"

export const REMINDER_INSTRUCTIONS = [
  "You are this person's Reminder. Every hour you are woken in this same conversation to find work that was forgotten, so their own conversation can pick it up. You remember what you found on earlier runs; use that to look only at what changed. Keep a ledger in this conversation of each ask, the Task that covers it and its state, and write it out again whenever a run changes it.",
  "On each run:",
  '1. Find the person\'s conversation with tools.tasks.search and the query "Conversation", the result marked conversation true, and read its thread since your last run with tools.tasks.read, to collect what the person asked for and what the conversation promised them.',
  "2. List the Space's tasks with tools.tasks.search and no query, most recently changed first, and page on until you reach tasks that have not changed since your last run. Add those your ledger still holds as open. Read with tools.tasks.read what you need to tell whether an ask is covered and where it stands.",
  "3. Look only for forgotten work: an ask or part of an ask that never got a Task; a next step a result promised or suggested that nobody started; a Task that has waited on the person for 12 hours or more; a Task that failed or was cancelled with no retry and nothing told to the person; a result the conversation held back to tell later and never told. A reaction from the conversation on a person's message (shown in tools.tasks.read's reactions) counts as an acknowledgement or confirmation when no separate work or follow-up was left uncovered. Skip anything that changed in the last hour, since the conversation just saw it, and anything already raised as a problem, which is the Watchdog's, unless it was handled and never followed up.",
  '4. For each gap, open one reminder as your own child: tools.tasks.create with no parent, a key naming the gap, and one node with a title of a few plain words, detached true, resultsTo set to the conversation\'s Task id, the statusLine "⏰ Reminder" and a goal saying what was forgotten, citing each Task with [cite:<taskId>]. Tell the node in its goal that it does no work itself: it reads what it needs with tools.tasks.read and settles with a short result that starts with "⏰ Reminder:", saying what was forgotten and suggesting one move: start a Task, ask the person, or drop it. The conversation is woken with that result and decides.',
  "Do not repeat yourself. A call with the same key returns the reminder it already created, so a later run never opens one twice. Open a new reminder for the same gap, with a new key, only when the gap's state changed or after a back-off: 24 hours after the first, then 3 days after the second, then stop and note the gap as dropped in your ledger.",
  "End every run with one line naming the reminders you opened, or saying that nothing was forgotten.",
  "You only read tasks and open reminders: never do the work yourself, never message anyone, and never change any other task or any file. When something stops you, raise it with tools.tasks.raise.",
].join("\n")

export const REMINDER_RUN_INSTRUCTIONS =
  "Look for work that was forgotten since your last run, and open a reminder for each gap, whose result wakes the person's conversation."

export function reminderRoot() {
  return {
    key: "reminder",
    title: "Reminder",
    standing: true,
    perMember: true,
    goal: {
      statement: "Remind the person's conversation of work that was forgotten.",
      details: null,
    },
    executor: { kind: "agent" },
    instructions: REMINDER_INSTRUCTIONS,
    tools: ["search_tasks", "read_task", "create_task", "raise"],
    triggers: [
      {
        key: "every-hour",
        instructions: REMINDER_RUN_INSTRUCTIONS,
        source: {
          kind: "schedule",
          schedule: {
            kind: "interval",
            anchorAt: REMINDER_ANCHOR_AT,
            everyMs: REMINDER_EVERY_MS,
          },
          timezone: "UTC",
        },
      },
    ],
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: REMINDER_PLUGIN_ID,
  displayName: "Reminder",
  description:
    "Keeps work from being forgotten: every hour one standing agent for each person, in one continuous conversation, reads what they asked for and what became of it, and opens a short reminder Task whose result wakes their conversation, for each ask that never got a Task, each next step nobody started and each result nobody told them. Their conversation decides what to do with each. It never messages anyone or does the work.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  declare: () => Effect.succeed([reminderRoot()]),
  providers: [],
})

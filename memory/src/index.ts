import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  pluginData,
  PluginSpaceDataSchema,
  type PluginPromptContext,
} from "@outer/authoring/plugin-data"
import type { PromptContribution } from "@outer/gate/contracts"
import type {
  PluginDeclareContext,
  SpaceDeclaration,
} from "@outer/gate/contracts/space-declaration"
import { Clock, Effect } from "effect"
import { memoryMaintenanceProgram } from "#memory/maintenance"
import { activeFacts, type Note } from "#memory/notes"
import { readMemory, recordUse } from "#memory/store"
import { MEMORY_SERVER_ID, memoryTools } from "#memory/tools"

const memoryServer = { entry: "src/mcp-server.ts" } as const

export function memoryDeclarations(
  context: PluginDeclareContext,
): ReadonlyArray<SpaceDeclaration> {
  return [
    {
      key: "maintenance",
      title: "Memory",
      standing: true,
      goal: {
        statement:
          "Maintain the Space's memory from the person's turns and Task results once a day when something changed.",
        details: null,
      },
      executor: {
        kind: "program",
        language: "code_mode",
        source: memoryMaintenanceProgram,
      },
      effects: [
        {
          tool: "send_message",
          target: { kind: "conversation", taskId: "$conversation" },
        },
        { tool: "raise" },
      ],
      triggers: [
        {
          key: "daily",
          source: {
            kind: "schedule",
            schedule: { kind: "cron", expression: "0 3 * * *" },
            timezone:
              typeof context.options.timezone === "string"
                ? context.options.timezone
                : "UTC",
          },
        },
      ],
    },
  ]
}

export function memoryPrompt(context: PluginPromptContext) {
  return Effect.gen(function* () {
    const scope = yield* pluginData(
      context.data,
      "scope",
      {},
      PluginSpaceDataSchema,
    )
    const now = yield* Clock.currentTimeMillis
    type ProfileFact = {
      id: string
      spaceId: string
      text: string
      at: string
      source: unknown
    }
    const load = (spaceId: string, held: ReadonlyArray<ProfileFact>) => {
      const select = (notes: ReadonlyMap<string, Note>) => {
        const facts = [...held]
        const used = new Set<string>()
        for (const note of notes.values()) {
          if (!["profile", "preference"].includes(note.kind)) continue
          for (const fact of activeFacts(note, now)) {
            const candidate = {
              id: note.id,
              spaceId,
              text: fact.text.slice(0, 1_000),
              at: fact.at,
              source: fact.source,
            }
            if (JSON.stringify([...facts, candidate]).length <= 6_000) {
              facts.push(candidate)
              used.add(note.id)
            }
          }
        }
        return { facts, used }
      }
      return Effect.gen(function* () {
        const { notes } = yield* readMemory(context.data, spaceId)
        const { facts, used } = select(notes)
        if (scope.writable)
          yield* recordUse(
            context.data,
            [...notes.values()].filter((note) => used.has(note.id)),
            now,
            spaceId,
          )
        return facts
      })
    }
    let facts = yield* load(scope.spaceId, [])
    if (!scope.shared && !scope.isMain && scope.mainSpaceId !== null) {
      const local = facts
      facts = yield* load(scope.mainSpaceId, local).pipe(
        Effect.orElseSucceed(() => local),
      )
    }
    if (facts.length === 0) return []
    const contribution: PromptContribution = {
      contributionId: "memory.profile",
      version: "1",
      content: `Memory:\n${JSON.stringify(facts)}`,
    }
    return [contribution]
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof Error ? cause : new Error(String(cause)),
    ),
  )
}

export default definePlugin({
  id: "memory",
  displayName: "Memory",
  description:
    "A profile, dated notes and a handbook of past work, maintained per Space in its own notes Folder.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  declare: (context) => Effect.succeed(memoryDeclarations(context)),
  promptSections: memoryPrompt,
  providers: [
    Provider.make({
      id: "memory",
      displayName: "Memory",
      description: "Read, remember, correct, forget and import memory.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: MEMORY_SERVER_ID,
          name: "Memory",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": memoryServer,
            "darwin-x64": memoryServer,
            "linux-arm64-glibc": memoryServer,
            "linux-x64-glibc": memoryServer,
          },
          tools: memoryTools.map((tool) => tool.descriptor),
        },
      ],
    }),
  ],
})

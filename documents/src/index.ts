import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import type {
  PluginDeclareContext,
  SpaceDeclaration,
} from "@outer/gate/contracts/space-declaration"
import { Effect, Option, Schema } from "effect"
import {
  SCRIBE_ANCHOR_AT,
  SCRIBE_EVERY_MS,
  SCRIBE_INSTRUCTIONS,
  SCRIBE_RUN_INSTRUCTIONS,
  scribeRoot,
} from "#documents/scribe"
import {
  DOCUMENTS_DIRECTORY,
  DOCUMENTS_PLUGIN_ID,
  DOCUMENTS_SERVER_ID,
  documentTools,
} from "#documents/tools"

export {
  DOCUMENTS_DIRECTORY,
  DOCUMENTS_PLUGIN_ID,
  SCRIBE_ANCHOR_AT,
  SCRIBE_EVERY_MS,
  SCRIBE_INSTRUCTIONS,
  SCRIBE_RUN_INSTRUCTIONS,
  scribeRoot,
}

export const DocumentsSettingsSchema = Schema.Struct({
  scribe: Schema.optional(Schema.Boolean),
})

const decodeSettings = Schema.decodeUnknownOption(DocumentsSettingsSchema)

export function scribeEnabledOf(
  options: PluginDeclareContext["options"],
): boolean {
  return Option.match(decodeSettings(options), {
    onNone: () => true,
    onSome: (settings) => settings.scribe ?? true,
  })
}

const documentsServer = { entry: "src/mcp-server.ts" } as const

const DOCUMENTS_PROMPT = [
  "## The Space's documents",
  "",
  `The Space's documents are Markdown pages people read, stored under ${DOCUMENTS_DIRECTORY}. Keep index.md current with what is happening, what is planned and what finished. Read and update them directly with list_docs, read_doc, update_doc and delete_doc (changes show live at once with no merge needed). Read the documents skill before you create or change a document.`,
].join("\n")

export const DOCUMENTS_CONVERSATION_INSTRUCTIONS = [
  "You are this Space's Documents assistant. People talk to you directly in the Documents sidebar, outside the Space's main conversation, to read, draft, edit, organize and ask questions about the Space's Markdown documents.",
  "The person sees only what you send with send_message (omit to so it stays in this thread). Your final text is never shown to them, so every reply is a send_message call; when a message only needs acknowledgement, use react.",
  "Read the documents skill before creating or changing a document. Use list_docs, read_doc, update_doc and delete_doc to inspect and update documents directly under .outer/documents/ — every update lands live on the page at once with no checkout or merge step.",
  "Always read a document with read_doc before editing it, and prefer targeted edits with update_doc's oldText and newText so you keep everything else the person or other Tasks wrote unless asked to replace it. When a person quotes a passage from a document, the quote names the document path; edit that page unless they ask for another.",
  "Use search_tasks and read_task when you need current task status or full task ids for [cite:<taskId>] chips. If a request needs deeper work checking files on a computer, running commands or looking something up on the web, create a child Task with create_task to gather what you need, then update the document and tell the person with send_message.",
  "In a shared Space, different people may talk to you in this thread; each message names who wrote it. Address the person who spoke.",
].join("\n")

export function documentsRoot() {
  return {
    key: "documents",
    title: "Documents",
    standing: true,
    wake: "each",
    executor: { kind: "agent" },
    instructions: DOCUMENTS_CONVERSATION_INSTRUCTIONS,
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: DOCUMENTS_PLUGIN_ID,
  displayName: "Documents",
  description:
    "The Space's documents: Markdown pages under .outer/documents/ updated live with update_doc, a standing Documents conversation in the sidebar, and Scribe to keep index.md current every 30 minutes.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  spaceDocuments: { directory: DOCUMENTS_DIRECTORY },
  declare: (space) =>
    Effect.succeed(
      scribeEnabledOf(space.options)
        ? [documentsRoot(), scribeRoot()]
        : [documentsRoot()],
    ),
  settings: {
    user: {
      schema: DocumentsSettingsSchema,
      form: {
        fields: [
          {
            type: "switch",
            key: "scribe",
            scope: "space",
            label: "Scribe",
            description:
              "Keep index.md updated every 30 minutes with active, waiting, and recent work.",
            defaultValue: true,
          },
        ],
      },
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: DOCUMENTS_PLUGIN_ID,
      },
    },
  },
  promptSections: { documents: DOCUMENTS_PROMPT },
  providers: [
    Provider.make({
      id: DOCUMENTS_PLUGIN_ID,
      displayName: "Documents",
      description: "Read, list, update and delete the Space's documents.",
      enabledByDefault: true,
      spaceImport: { exportName: "documents" },
      capabilities: [
        { type: "skill" as const, id: "documents", enabled: true },
        {
          type: "managed_mcp_server",
          serverId: DOCUMENTS_SERVER_ID,
          name: "Documents",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": documentsServer,
            "darwin-x64": documentsServer,
            "linux-arm64-glibc": documentsServer,
            "linux-x64-glibc": documentsServer,
          },
          tools: documentTools.map((tool) => tool.descriptor),
        },
      ],
    }),
  ],
})

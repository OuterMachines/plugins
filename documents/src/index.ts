import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"

export const DOCUMENTS_PLUGIN_ID = "documents"
export const DOCUMENTS_DIRECTORY = ".outer/documents/"

const DOCUMENTS_PROMPT = [
  "## The Space's documents",
  "",
  `The Space's documents are Markdown pages people read: files under ${DOCUMENTS_DIRECTORY} in the Space folder, which is your working directory, never under your Task's own folder. Keep ${DOCUMENTS_DIRECTORY}index.md current with what is happening, what is planned and what finished. Read the documents skill before you create or change a document.`,
].join("\n")

export default definePlugin({
  id: DOCUMENTS_PLUGIN_ID,
  displayName: "Documents",
  description:
    "The Space's documents: read-only Markdown pages under .outer/documents/ that its agents keep current with what is happening, what is planned and what happened. People read them from the document button beside the call button, quote from them, and follow their links, task chips and mentions.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  spaceDocuments: { directory: DOCUMENTS_DIRECTORY },
  promptSections: { documents: DOCUMENTS_PROMPT },
  providers: [
    Provider.make({
      id: DOCUMENTS_PLUGIN_ID,
      displayName: "Documents",
      description: "How to write and keep current the Space's documents.",
      enabledByDefault: true,
      spaceImport: { exportName: "documents" },
      capabilities: [
        { type: "skill" as const, id: "documents", enabled: true },
      ],
    }),
  ],
})

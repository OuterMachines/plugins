import { pluginData, type PluginDataCall } from "@outer/authoring/plugin-data"
import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { Effect, Schema, type Types } from "effect"

export const DOCUMENTS_PLUGIN_ID = "documents"
export const DOCUMENTS_SERVER_ID = "documents"
export const DOCUMENTS_DIRECTORY = ".outer/documents/"

const WriteResultSchema = Schema.Struct({
  versionId: Schema.String,
})

const ListDocsSchema = Schema.Struct({
  prefix: Schema.optionalKey(Schema.String),
})

const ReadDocSchema = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
})

const MAX_DOCUMENT_CHARS = 1_048_576

const UpdateDocSchema = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  content: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DOCUMENT_CHARS)),
  ),
  oldText: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DOCUMENT_CHARS)),
  ),
  newText: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DOCUMENT_CHARS)),
  ),
  replaceAll: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((input) => {
    const hasContent = input.content !== undefined
    const hasOld = input.oldText !== undefined
    const hasNew = input.newText !== undefined
    if (hasContent && (hasOld || hasNew))
      return "Provide either full content or oldText/newText, not both."
    if (!hasContent && (!hasOld || !hasNew))
      return "Provide either full content, or both oldText and newText."
    if (hasOld && input.oldText.length === 0)
      return "oldText must be non-empty when editing part of a document."
    return undefined
  }),
)

const DeleteDocSchema = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
})

function stripDocumentDirectory(raw: string) {
  let path = raw.trim()
  while (path.startsWith("./")) path = path.slice(2)
  if (path.startsWith(DOCUMENTS_DIRECTORY))
    path = path.slice(DOCUMENTS_DIRECTORY.length)
  return path
}

function normalizeDocumentPath(raw: string) {
  const relative = stripDocumentDirectory(raw)
  if (relative.length === 0)
    return Effect.fail(new Error("Document path must not be empty."))
  if (relative.startsWith("/"))
    return Effect.fail(
      new Error(
        `Document path "${raw}" must be relative to ${DOCUMENTS_DIRECTORY}.`,
      ),
    )
  if (!relative.endsWith(".md"))
    return Effect.fail(new Error(`Document path "${raw}" must end with .md.`))
  const parts = relative.split("/")
  if (
    parts.some(
      (part) =>
        part.length === 0 ||
        part === "." ||
        part === ".." ||
        part.includes("\0") ||
        part.includes("\\"),
    )
  )
    return Effect.fail(
      new Error(
        `Document path "${raw}" is not a valid path inside ${DOCUMENTS_DIRECTORY}.`,
      ),
    )
  return Effect.succeed({
    relative,
    full: `${DOCUMENTS_DIRECTORY}${relative}`,
  })
}

function normalizeDocumentPrefix(raw: string | undefined) {
  if (raw === undefined || raw.trim().length === 0)
    return Effect.succeed(DOCUMENTS_DIRECTORY)
  const relative = stripDocumentDirectory(raw)
  if (relative.startsWith("/"))
    return Effect.fail(
      new Error(
        `Document prefix "${raw}" must be relative to ${DOCUMENTS_DIRECTORY}.`,
      ),
    )
  const parts = relative.split("/").filter((part) => part.length > 0)
  if (
    parts.some(
      (part) =>
        part === "." ||
        part === ".." ||
        part.includes("\0") ||
        part.includes("\\"),
    )
  )
    return Effect.fail(
      new Error(
        `Document prefix "${raw}" is not a valid path inside ${DOCUMENTS_DIRECTORY}.`,
      ),
    )
  const suffix = relative.endsWith("/")
    ? `${parts.join("/")}/`
    : parts.join("/")
  return Effect.succeed(`${DOCUMENTS_DIRECTORY}${suffix}`)
}

function listDocs(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof ListDocsSchema>,
) {
  return Effect.gen(function* () {
    const prefix = yield* normalizeDocumentPrefix(input.prefix)
    const files = yield* pluginData(
      data,
      "list",
      { folder: true, prefix },
      Schema.Array(Schema.String),
    )
    return {
      directory: DOCUMENTS_DIRECTORY,
      documents: files
        .filter((file) => file.startsWith(DOCUMENTS_DIRECTORY))
        .map((file) => file.slice(DOCUMENTS_DIRECTORY.length)),
    }
  })
}

function readDoc(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof ReadDocSchema>,
) {
  return Effect.gen(function* () {
    const target = yield* normalizeDocumentPath(input.path ?? "index.md")
    const content = yield* pluginData(
      data,
      "read",
      { folder: true, path: target.full },
      Schema.NullOr(Schema.String),
    )
    return {
      path: target.relative,
      exists: content !== null,
      content,
    }
  })
}

function applyPartialEdit(input: {
  readonly path: string
  readonly current: string | null
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean | undefined
}) {
  if (input.current === null)
    return Effect.fail(
      new Error(
        `Document "${input.path}" does not exist yet. Provide full content to create it.`,
      ),
    )
  const first = input.current.indexOf(input.oldText)
  if (first === -1)
    return Effect.fail(
      new Error(
        `Could not find oldText in "${input.path}". Read the current document with read_doc first.`,
      ),
    )
  if (input.replaceAll === true) {
    const parts = input.current.split(input.oldText)
    const occurrences = parts.length - 1
    const projectedLength =
      input.current.length +
      occurrences * (input.newText.length - input.oldText.length)
    if (projectedLength > MAX_DOCUMENT_CHARS)
      return Effect.fail(
        new Error(
          `Document "${input.path}" would exceed the maximum size of ${MAX_DOCUMENT_CHARS} characters.`,
        ),
      )
    return Effect.succeed(parts.join(input.newText))
  }
  if (input.current.indexOf(input.oldText, first + input.oldText.length) !== -1)
    return Effect.fail(
      new Error(
        `oldText matched multiple times in "${input.path}". Include more surrounding context or set replaceAll true.`,
      ),
    )
  const projectedLength =
    input.current.length - input.oldText.length + input.newText.length
  if (projectedLength > MAX_DOCUMENT_CHARS)
    return Effect.fail(
      new Error(
        `Document "${input.path}" would exceed the maximum size of ${MAX_DOCUMENT_CHARS} characters.`,
      ),
    )
  return Effect.succeed(
    `${input.current.slice(0, first)}${input.newText}${input.current.slice(first + input.oldText.length)}`,
  )
}

function updateDoc(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof UpdateDocSchema>,
) {
  return Effect.gen(function* () {
    const target = yield* normalizeDocumentPath(input.path)
    const current = yield* pluginData(
      data,
      "read",
      { folder: true, path: target.full },
      Schema.NullOr(Schema.String),
    )
    const nextContent =
      input.content !== undefined
        ? input.content
        : yield* applyPartialEdit({
            path: target.relative,
            current,
            oldText: input.oldText ?? "",
            newText: input.newText ?? "",
            replaceAll: input.replaceAll,
          })
    if (nextContent === current)
      return {
        path: target.relative,
        changed: false,
        created: false,
        versionId: null,
      }
    const written = yield* pluginData(
      data,
      "write",
      {
        folder: true,
        files: [{ path: target.full, content: nextContent }],
        expected: [{ path: target.full, content: current }],
      },
      WriteResultSchema,
    )
    return {
      path: target.relative,
      changed: true,
      created: current === null,
      versionId: written.versionId,
    }
  })
}

function deleteDoc(
  data: PluginDataCall,
  input: Schema.Schema.Type<typeof DeleteDocSchema>,
) {
  return Effect.gen(function* () {
    const target = yield* normalizeDocumentPath(input.path)
    const current = yield* pluginData(
      data,
      "read",
      { folder: true, path: target.full },
      Schema.NullOr(Schema.String),
    )
    if (current === null)
      return {
        path: target.relative,
        deleted: false,
        versionId: null,
      }
    const written = yield* pluginData(
      data,
      "write",
      {
        folder: true,
        files: [{ path: target.full, content: null }],
        expected: [{ path: target.full, content: current }],
      },
      WriteResultSchema,
    )
    return {
      path: target.relative,
      deleted: true,
      versionId: written.versionId,
    }
  })
}

const inputSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

type DocumentToolAnnotations = {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

const READ_DOCS: DocumentToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

const WRITE_DOCS: DocumentToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

const DELETE_DOCS: DocumentToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
}

type DocumentToolRun = (
  data: PluginDataCall,
  args: Schema.Schema.Type<typeof Schema.JsonObject>,
) => Effect.Effect<string, Error>

function documentTool<A, I, B>(definition: {
  readonly name: string
  readonly description: string
  readonly schema: Schema.Codec<A, I>
  readonly annotations: DocumentToolAnnotations
  readonly run: (data: PluginDataCall, args: A) => Effect.Effect<B, Error>
}) {
  const decode = Schema.decodeUnknownEffect(definition.schema)
  const run: DocumentToolRun = (data, args) =>
    decode(args).pipe(
      Effect.mapError((issue) => new Error(issue.toString().trim())),
      Effect.flatMap((decoded) => definition.run(data, decoded)),
      Effect.map((answer) => JSON.stringify(answer)),
    )
  const descriptor: Types.Mutable<ManagedMcpServerTool> = {
    name: definition.name,
    description: definition.description,
    inputSchema: inputSchema(definition.schema),
    annotations: definition.annotations,
    internal: true,
  }
  return { descriptor, run }
}

export const documentTools = [
  documentTool({
    name: "list_docs",
    description:
      "List the Markdown documents in this Space's documents folder (.outer/documents/). Returns paths relative to .outer/documents/, such as index.md or plan/benchmarks.md.",
    schema: ListDocsSchema,
    annotations: READ_DOCS,
    run: listDocs,
  }),
  documentTool({
    name: "read_doc",
    description:
      "Read a Markdown document from this Space's documents folder (.outer/documents/). Defaults to index.md when path is omitted.",
    schema: ReadDocSchema,
    annotations: READ_DOCS,
    run: readDoc,
  }),
  documentTool({
    name: "update_doc",
    description:
      "Create or update a Markdown document in this Space's documents folder (.outer/documents/) immediately, with live updates to the Documents view and no checkout or merge needed. Pass path (such as index.md or plan/benchmarks.md) and either full content or oldText + newText for a targeted edit.",
    schema: UpdateDocSchema,
    annotations: WRITE_DOCS,
    run: updateDoc,
  }),
  documentTool({
    name: "delete_doc",
    description:
      "Delete a Markdown document from this Space's documents folder (.outer/documents/) immediately.",
    schema: DeleteDocSchema,
    annotations: DELETE_DOCS,
    run: deleteDoc,
  }),
]

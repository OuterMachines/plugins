import {
  HandleFileIdentitySchema,
  type HandleFileView,
} from "@outer/gate/contracts/handles"
import { ProgramJobInputFileSchema } from "@outer/gate/contracts/space-resources"
import { Option, Schema } from "effect"

const relative = ProgramJobInputFileSchema.fields.path
const reference = Schema.Union([relative, ProgramJobInputFileSchema])
export const FeedFilesSchema = Schema.Array(reference)
  .check(Schema.isMaxLength(32))
  .annotate({
    description:
      "Use a Folder reference such as {alias, path, revision?} or a Task-relative path. Only subscribers with access to all referenced files receive this post.",
  })

const stored = Schema.Struct({
  ...HandleFileIdentitySchema.fields,
  path: relative,
  revision: ProgramJobInputFileSchema.fields.revision,
})
export type FeedFile = typeof stored.Type | string
export type FileView = HandleFileView | undefined
const decodeFiles = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Union([stored, Schema.String]))),
)
export const parseFiles = (json: string): readonly FeedFile[] =>
  Option.getOrElse(decodeFiles(json), () => [""])

export function fileQuery(
  raw: readonly (typeof reference.Type)[],
  saved: readonly FeedFile[],
) {
  return {
    aliases: [
      ...new Set(
        raw.map((file) =>
          typeof file === "string" ? file.split("/", 1)[0]! : file.alias,
        ),
      ),
    ],
    resources: [
      ...new Set(
        saved.flatMap((file) =>
          typeof file === "string" ? [] : [file.resource],
        ),
      ),
    ],
  }
}

export const fileKey = (file: FeedFile) =>
  typeof file === "string" ? null : JSON.stringify([file.resource, file.path])

export function resolveFiles(
  files: typeof FeedFilesSchema.Type,
  view: FileView,
) {
  const result: Array<typeof stored.Type> = []
  for (const file of files) {
    if (!view) return undefined
    const native = typeof file === "string"
    const path = native ? file : file.path
    const separator = path.indexOf("/")
    const prefix = native ? path.slice(0, separator) : file.alias
    const named = view.folders.find(
      (folder) => folder.alias === prefix && (!native || separator > 0),
    )
    const folder =
      named ??
      (native ? view.folders.find((folder) => folder.primary) : undefined)
    if (!folder) {
      if (!native) return undefined
      result.push({ resource: view.workspace, path })
      continue
    }
    const revision = native ? undefined : file.revision
    if (
      (!native && file.mode && file.mode !== folder.mode) ||
      (revision && revision.mode !== folder.mode) ||
      (revision?.mode === "versioned" &&
        revision.version.folderId !== folder.folderId)
    )
      return undefined
    result.push({
      resource: folder.resource,
      path: native && named ? path.slice(separator + 1) : path,
      ...(revision ? { revision } : {}),
    })
  }
  return result
}

export function visibleFiles(files: readonly FeedFile[], view: FileView) {
  const result: string[] = []
  const references: Array<typeof ProgramJobInputFileSchema.Type> = []
  for (const file of files) {
    if (!view || typeof file === "string") return undefined
    if (file.resource === view.workspace) {
      result.push(file.path)
      continue
    }
    const folder = view.folders.find((item) => item.resource === file.resource)
    if (!folder) return undefined
    const { alias, mode } = folder
    references.push({
      alias,
      mode,
      path: file.path,
      ...(file.revision ? { revision: file.revision } : {}),
    })
    result.push(alias + "/" + file.path)
  }
  return { files: result, references }
}

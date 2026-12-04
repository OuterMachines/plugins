import type { FolderContentStore } from "@outer/services/folder-content"
import {
  materializeFolderLogicalWorkspaceSet,
  validateFolderLogicalMaterializationSet,
} from "@outer/services/sandbox"
import { Effect } from "effect"

export function prepareProcessorWorkspace(input: {
  readonly materializations: unknown
  readonly hostRoot: string
  readonly deferred: boolean
  readonly content: Pick<FolderContentStore, "exportFile">
}) {
  return Effect.gen(function* () {
    const materializations = yield* validateFolderLogicalMaterializationSet(
      input.materializations,
    )
    if (
      materializations.some(
        (page) =>
          page.logicalTarget !== "/workspace/processor" ||
          page.entries.some(
            (entry) =>
              (entry.path !== "skills" && !entry.path.startsWith("skills/")) ||
              (entry.kind === "file" && entry.mode !== 0o444),
          ),
      )
    )
      return yield* Effect.fail(
        new Error(
          "Processor workspace must contain only exact read-only Skill inputs.",
        ),
      )
    if (!input.deferred)
      yield* materializeFolderLogicalWorkspaceSet({
        root: input.hostRoot,
        materializations,
        content: input.content,
      })
    return materializations
  })
}

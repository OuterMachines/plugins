import type { FolderContentStore } from "@outer/services/folder-content"
import {
  materializeFolderLogicalWorkspaceSet,
  validateFolderLogicalMaterializationSet,
  type SandboxRunInput,
} from "@outer/services/sandbox"
import { Effect } from "effect"
import { Path } from "effect/Path"
import { folderName } from "#just-bash/folder-name"

export function prepareFolderCaches(input: {
  readonly directory: SandboxRunInput["folderExecutionDirectory"]
  readonly materializedRoot: string
  readonly deferred: boolean
  readonly content: Pick<FolderContentStore, "exportFile">
}) {
  return Effect.gen(function* () {
    const path = yield* Path
    if (input.directory?.kind !== "folder_workspace") return []
    return yield* Effect.forEach(
      input.directory.mounts,
      (mount) =>
        Effect.gen(function* () {
          if (mount.placement !== "copied_in") return []
          const inputs = mount.isolation.preparedCacheInputs ?? []
          const targets = inputs.map((pages) => pages[0].logicalTarget)
          if (
            inputs.length !== mount.preparedCacheMounts.length ||
            new Set(targets).size !== targets.length
          )
            return yield* Effect.fail(
              new Error(
                "Prepared Folder cache inputs are incomplete or duplicated.",
              ),
            )
          return yield* Effect.forEach(
            inputs,
            (pages) =>
              Effect.gen(function* () {
                const materializations =
                  yield* validateFolderLogicalMaterializationSet(pages)
                const logicalTarget = pages[0].logicalTarget
                const cache = mount.preparedCacheMounts.find(
                  (candidate) => candidate.targetPath === logicalTarget,
                )
                if (!cache)
                  return yield* Effect.fail(
                    new Error(
                      "Prepared Folder input has no committed cache mount.",
                    ),
                  )
                const hostRoot = path.join(
                  input.materializedRoot,
                  "folder-prepared",
                  yield* folderName(mount.workspaceId),
                  encodeURIComponent(cache.mountId),
                )
                if (!input.deferred)
                  yield* materializeFolderLogicalWorkspaceSet({
                    root: hostRoot,
                    materializations,
                    content: input.content,
                  })
                return { hostRoot, logicalTarget, materializations }
              }),
            { concurrency: 1 },
          )
        }),
      { concurrency: 1 },
    ).pipe(Effect.map((roots) => roots.flat()))
  })
}

import type { PluginPlaceProviderContext } from "@outer/authoring"
import {
  PlaceProviderOpsService,
  prepareHostFolderWorkspace,
  WorkspaceProviderService,
} from "@outer/services/sandbox"
import { Effect, Layer } from "effect"

export function createLocalComputerWorkspaceProviderLayer(
  input: PluginPlaceProviderContext,
) {
  if (!input.personId?.trim()) {
    throw new Error("Local Computer workspace provider requires a user id.")
  }
  return Layer.succeed(
    WorkspaceProviderService,
    WorkspaceProviderService.of({
      prepare: (prepareInput) =>
        prepareHostFolderWorkspace({
          providerId: "local-computer",
          prepareInput,
        }),
      release: () => Effect.void,
    }),
  )
}

export function createLocalComputerPlaceProviderOpsLayer(
  _input: PluginPlaceProviderContext,
) {
  return Layer.succeed(
    PlaceProviderOpsService,
    PlaceProviderOpsService.of({
      onSupervisorStart() {},
      onSupervisorStop() {},
    }),
  )
}

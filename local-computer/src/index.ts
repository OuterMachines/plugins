import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  PlaceProtocol,
  WorkspaceProviderProtocol,
} from "@outer/services/protocols"

import {
  createLocalComputerPlaceProviderOpsLayer,
  createLocalComputerWorkspaceProviderLayer,
} from "@outer/plugin-local-computer/runtime"
import { localComputerHostPlaces } from "#outer-plugin-local-computer/host-place"

const localComputerService = Provider.make({
  id: "local-computer",
  displayName: "Local Computer",
  description: "Runs Invocations directly on this computer.",
  enabledByDefault: true,
  capabilities: [
    {
      type: "place",
      providerId: "local-computer",
      trust: "verified_host_extension",
      displayName: "Local Computer",
      serviceId: "local-computer",
      description:
        "Runs Tasks in its owner's own shell on this computer, or in a sandbox of it.",
      protocol: PlaceProtocol.ref,
    },
    {
      type: "workspace_provider",
      providerId: "local-computer",
      workspaceIsolationOwner: "folder_owned",
      workspaceKinds: ["real_files"],
      compatibleConfinementClasses: ["kernel_confined", "unconfined"],
      displayName: "Local Computer",
      serviceId: "local-computer",
      description: "Runs Invocations directly on this computer.",
      protocol: WorkspaceProviderProtocol.ref,
      runtimeTarget: {
        providerId: "local-computer",
        environment: "host",
        os: process.platform,
        arch: process.arch,
      },
      placeSemantics: {
        executionFileUrlMode: "gateway_file_route",
        transportAttachmentPath: "host",
        requiresActiveRunMountContext: false,
        implicitExternalApprovalMounts: "working_directory",
      },
    },
  ],
  runtimeMetadata: {
    workspaceProviderId: "local-computer",
  },
  resolveRuntimeTarget() {
    return {
      providerId: "local-computer",
      environment: "host",
      os: process.platform,
      arch: process.arch,
    }
  },
  resolveState() {
    return {
      available: true,
    }
  },
  createRuntimeLayer: createLocalComputerWorkspaceProviderLayer,
  createProviderOpsLayer: createLocalComputerPlaceProviderOpsLayer,
})

export default definePlugin({
  id: "local-computer",
  name: "Local Computer",
  description: "Runs Invocations directly on this computer.",
  image: "./assets/icon.png",
  enabledByDefault: true,
  hostPlaces: localComputerHostPlaces,
  providers: [localComputerService],
})

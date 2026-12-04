import { Layer } from "effect"
import { definePlugin } from "@outer/authoring/plugin"
import type { PluginPlaceProviderContext } from "@outer/authoring"
import { Provider } from "@outer/authoring/runtime"
import {
  PlaceProtocol,
  WorkspaceProviderProtocol,
} from "@outer/services/protocols"

import {
  SANDBOX_PLUGIN_ID,
  SANDBOX_PROVIDER_ID,
  SANDBOX_SERVICE_ID,
} from "#just-bash/config"
import { justBashHostPlaces } from "#just-bash/host-place"
import {
  createPlaceProviderOpsLayer,
  createVirtualWorkspaceProviderLayer,
} from "#just-bash/runtime"
import * as NodeCrypto from "@outer/utils/node-crypto"

const sandboxService = Provider.make({
  id: SANDBOX_SERVICE_ID,
  displayName: "just-bash",
  description:
    "Runs program Tasks with just-bash's built-in commands, each over its own folder copy, on every computer.",
  enabledByDefault: false,
  capabilities: [
    {
      type: "place",
      providerId: SANDBOX_PROVIDER_ID,
      trust: "verified_host_extension",
      displayName: "just-bash",
      serviceId: SANDBOX_SERVICE_ID,
      description:
        "Runs program Tasks with just-bash's built-in commands, each over its own folder copy, on every computer.",
      protocol: PlaceProtocol.ref,
    },
    {
      type: "workspace_provider",
      providerId: SANDBOX_PROVIDER_ID,
      workspaceIsolationOwner: "place_owned",
      workspaceKinds: ["virtual_snapshot"],
      compatibleConfinementClasses: [
        "container_confined",
        "kernel_confined",
        "unconfined",
        "vm_confined",
      ],
      displayName: "just-bash",
      serviceId: SANDBOX_SERVICE_ID,
      description:
        "Holds a Task's files in a place-owned virtual snapshot workspace.",
      protocol: WorkspaceProviderProtocol.ref,
      runtimeTarget: {
        providerId: SANDBOX_PROVIDER_ID,
        environment: "virtual",
        os: "virtual",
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
  resolveRuntimeTarget() {
    return {
      providerId: SANDBOX_PROVIDER_ID,
      environment: "virtual",
      os: "virtual",
      arch: process.arch,
    }
  },
  resolveState() {
    return {
      available: true,
    }
  },
  createRuntimeLayer: (input: PluginPlaceProviderContext) =>
    createVirtualWorkspaceProviderLayer(input).pipe(
      Layer.provide(NodeCrypto.layer),
    ),
  createProviderOpsLayer: createPlaceProviderOpsLayer,
})

export default definePlugin({
  hostPlaces: justBashHostPlaces,
  prepare: {
    assets: [
      {
        kind: "copy",
        fromPackage: "quickjs-emscripten",
        path: "@jitl/quickjs-wasmfile-release-sync/wasm",
        target: "emscripten-module.wasm",
        resolve: true,
        when: ["emscripten-module.wasm"],
      },
      {
        kind: "copy",
        fromPackage: "sql.js",
        path: "dist/sql-wasm.wasm",
        target: "sql-wasm.wasm",
        when: ['"sql-wasm.wasm"'],
      },
    ],
  },
  id: SANDBOX_PLUGIN_ID,
  name: "just-bash",
  description:
    "The virtual sandbox every computer offers: a program Task runs its commands in just-bash over its own folder copy, and restarts on a machine when it needs a real program.",
  image: "./assets/vercel.svg",
  enabledByDefault: true,
  providers: [sandboxService],
})

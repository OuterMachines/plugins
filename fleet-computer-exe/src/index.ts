import { definePlugin } from "@outer/authoring/plugin"
import { vmBaseToolsVmSetup } from "@outer/services/place"
import {
  EXE_ACCOUNT_KIND,
  exeAccountAdapters,
  exeAccounts,
  exeAccountsDeclaration,
} from "#fleet-computer-exe/accounts"
import { EXE_PLUGIN_ID } from "#fleet-computer-exe/ids"
import { EXE_REGIONS } from "#fleet-computer-exe/regions"

export { exeInfrastructureHostProvider } from "#fleet-computer-exe/infrastructure-host-provider"

export default definePlugin({
  id: EXE_PLUGIN_ID,
  name: "exe.dev",
  description:
    "Provisions admitted Outer host images on exe.dev through its authenticated API.",
  tags: ["place", "fleet", "infrastructure-host"],
  image: "./assets/exe.png",
  enabledByDefault: false,
  vmSetup: vmBaseToolsVmSetup,
  accounts: exeAccountsDeclaration,
  credentialOperationAdapters: exeAccountAdapters,
  setup: {
    label: "Add your exe.dev key",
    description:
      "Outer makes your hosted computers with an exe.dev API key of yours.",
    account: EXE_ACCOUNT_KIND,
  },
  infrastructureHostProviders: [
    {
      providerId: "exe.dev",
      providerKind: "exe.dev",
      displayName: "exe.dev",
      module: "dist/infrastructure-host-provider.mjs",
      exportName: "exeInfrastructureHostProvider",
      account: EXE_ACCOUNT_KIND,
      setup: {
        regions: EXE_REGIONS.map((region) => ({ ...region })),
        sizes: [
          { value: "default", label: "Default: exe.dev's own size" },
          { value: "s", label: "Small: 2 processors, 4 GB" },
          { value: "m", label: "Medium: 4 processors, 8 GB" },
          { value: "l", label: "Large: 8 processors, 16 GB" },
        ],
        image: {
          description:
            "Leave empty to start from exe.dev's own image and install Outer on it. Or name an Outer gateway image, pinned by its digest.",
          placeholder: "ghcr.io/…/outer-gateway@sha256:…",
        },
      },
      protocol: {
        id: "outer.infrastructure-host-provider",
        version: "1.0.0",
        range: "^1.0.0",
      },
      seam: { package: "@outer/fleet-computer-provider", schemaVersion: 1 },
    },
  ],
  providers: [exeAccounts],
})

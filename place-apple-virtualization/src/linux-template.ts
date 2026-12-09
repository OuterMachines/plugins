import {
  VM_BASE_TOOLS_INPUT_ROOT,
  VM_BASE_TOOLS_UBUNTU_PACKAGES,
  vmBaseToolsImageCommands,
} from "@outer/services/place"
import {
  APPLE_LINUX_TEMPLATE_INPUTS_ROOT,
  APPLE_LINUX_TEMPLATE_ROOTFS,
  appleLinuxTemplatePackages,
  appleLinuxTemplateRecipe,
} from "@outermachines/visor/apple/linux-template/build"
import {
  APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
  appleVirtualizationLinuxGuestRuntimePacks,
} from "#apple-virtualization/guest-runtime-packs"
import {
  APPLE_LINUX_ATTACHED_EXEC_SERVER,
  appleTemplateLabelsRecord,
} from "#apple-virtualization/template-labels"

export const APPLE_LINUX_TEMPLATE_ID_PREFIX =
  "outer.apple-virtualization.linux-aarch64.ubuntu-24.04"

export const APPLE_LINUX_EXTRA_INPUT_ROOTS = [VM_BASE_TOOLS_INPUT_ROOT] as const

const APPLE_LINUX_GUEST_NAME = "outer"

export const APPLE_LINUX_TEMPLATE_PACKAGES = appleLinuxTemplatePackages(
  VM_BASE_TOOLS_UBUNTU_PACKAGES,
)

export const appleLinuxTemplate = (initSha256: string) =>
  appleLinuxTemplateRecipe({
    templateIdPrefix: APPLE_LINUX_TEMPLATE_ID_PREFIX,
    guestName: APPLE_LINUX_GUEST_NAME,
    extraPackages: VM_BASE_TOOLS_UBUNTU_PACKAGES,
    imageCommands: [
      ...vmBaseToolsImageCommands({
        inputsRoot: APPLE_LINUX_TEMPLATE_INPUTS_ROOT,
        architecture: "arm64",
        rootfs: APPLE_LINUX_TEMPLATE_ROOTFS,
      }),
      `install -d -m 0700 ${APPLE_LINUX_TEMPLATE_ROOTFS}/var/lib/${APPLE_LINUX_GUEST_NAME}`,
    ],
    initSha256,
    fingerprintInputs: {
      guestRuntimePacks: appleVirtualizationLinuxGuestRuntimePacks,
      capabilities: [APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL],
    },
    labels: appleTemplateLabelsRecord({
      guestRuntimePacks: appleVirtualizationLinuxGuestRuntimePacks,
      execPackCache: APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
      attachedExecServer: APPLE_LINUX_ATTACHED_EXEC_SERVER,
    }),
  })

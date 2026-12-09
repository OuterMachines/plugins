import {
  vmBaseToolsImageCommands,
  VM_BASE_TOOLS_UBUNTU_PACKAGES,
} from "@outer/services/place"
import { VISOR_AGENT_DISK_LABEL } from "@outermachines/visor/disk/read-only-disk"
import type {
  ManagedGuestAgentDisk,
  ManagedGuestInit,
  ManagedGuestKernel,
  ManagedGuestNames,
  ManagedGuestRecipe,
} from "@outermachines/visor/firecracker/guest-image"

export const FIRECRACKER_GUEST_AGENT_DISK: ManagedGuestAgentDisk = {
  format: "outer.attached-exec-server.v2",
  agentPath: "agent/visor-agent",
  runtimeFolder: "runtime",
  label: VISOR_AGENT_DISK_LABEL,
}

const OUTER_MANAGED_GUEST_NAMES: ManagedGuestNames = {
  bootPrefix: "outer",
  agentDisk: FIRECRACKER_GUEST_AGENT_DISK,
  hostname: "outer",
  diskLabel: "outer-fc",
  stateFolder: "/var/lib/visor",
  fenceFile: "/var/lib/visor/agent-fence.json",
  agentProgram: "/usr/sbin/outer-exec-server",
  buildSourcesName: "outer",
}

export const FIRECRACKER_GUEST_PACKAGES = VM_BASE_TOOLS_UBUNTU_PACKAGES

export const firecrackerGuestRecipe = (input: {
  readonly kernel: ManagedGuestKernel
  readonly init: ManagedGuestInit
}): ManagedGuestRecipe => ({
  names: OUTER_MANAGED_GUEST_NAMES,
  packages: FIRECRACKER_GUEST_PACKAGES,
  kernel: input.kernel,
  init: input.init,
  imageCommands: (commandInput) => [
    ...vmBaseToolsImageCommands(commandInput),
    `install -d -m 0700 ${commandInput.rootfs}/var/lib/outer`,
  ],
})

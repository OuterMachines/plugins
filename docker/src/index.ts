import { definePlugin } from "@outer/authoring/plugin"
import { dockerVmSetup } from "#docker/vm-setup"

export {
  DOCKER_APT_PACKAGES,
  DOCKER_DAEMON_CONFIG,
  DOCKER_KERNEL_MODULES,
  DOCKER_VM_BOOT_SECTION_ID,
  DOCKER_VM_SETUP_SECTION_ID,
  dockerVmSetup,
} from "#docker/vm-setup"

export const DOCKER_PLUGIN_ID = "docker"

export default definePlugin({
  id: DOCKER_PLUGIN_ID,
  name: "Docker",
  displayName: "Docker",
  description:
    "Installs Docker in every Space's VM and starts it on each boot, with containers reaching the network through the Space's egress broker.",
  tags: ["docker", "containers", "vm"],
  image: "./assets/docker.svg",
  enabledByDefault: false,
  vmSetup: dockerVmSetup,
})

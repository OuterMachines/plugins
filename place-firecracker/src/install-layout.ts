import {
  type FirecrackerInstallLayout,
  firecrackerInstallPaths,
} from "@outermachines/visor/firecracker/install-layout"

export const OUTER_FIRECRACKER_INSTALL_LAYOUT: FirecrackerInstallLayout = {
  releasesRoot: "/opt/outer-firecracker/releases",
  configRoot: "/etc/outer-firecracker",
  stateRoot: "/var/lib/outer-firecracker",
  runRoot: "/run/outer-firecracker",
  serviceName: "outer-firecracker-broker.service",
  serviceDescription: "Privileged Firecracker broker",
  callerRecordFile: "computer.json",
  releaseAddressSchema: "outer.firecracker-release-address.v1",
  rootfsArtifactRef: "outer-firecracker-managed-guest-rootfs",
  readOnlyDiskFolder: "outer-drives",
  namespacePrefix: "cell_3a",
  setupUplink: {
    hostInterfacePrefix: "astu",
    namespaceTable: "outer_setup_uplink",
    hostTablePrefix: "outer_uplink_",
    ruleCommentPrefix: "outer-uplink-",
    addressBlock: 16,
  },
}

export const FIRECRACKER_BROKER_REQUEST_DEFAULTS = {
  request: "/etc/outer-firecracker/install-request.json",
  jailerUidBase: "900000",
  jailerGidBase: "900000",
  cgroupRoot: "/sys/fs/cgroup/outer-firecracker",
  stateRoot: "/var/lib/outer-firecracker/state",
}

export const OUTER_FIRECRACKER_INSTALL_PATHS = firecrackerInstallPaths(
  OUTER_FIRECRACKER_INSTALL_LAYOUT,
)

export const OUTER_FIRECRACKER_BROKER = {
  socketPath: OUTER_FIRECRACKER_INSTALL_PATHS.socketPath,
  serviceName: OUTER_FIRECRACKER_INSTALL_LAYOUT.serviceName,
  notRunning:
    "The Firecracker broker on this computer is not running: start outer-firecracker-broker as root, with systemctl start outer-firecracker-broker.",
  caller: "this Gateway",
}

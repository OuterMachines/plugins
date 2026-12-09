export const VM_DESKTOP_PLUGIN_ID = "vm-desktop"
export const VM_DESKTOP_SERVER_ID = "vm-desktop"

export const VM_DESKTOP_DISPLAY = ":1"
export const VM_DESKTOP_RUN_DIRECTORY = "/run/outer-desktop"
export const VM_DESKTOP_BUS = `${VM_DESKTOP_RUN_DIRECTORY}/bus`
export const VM_DESKTOP_HOME_FILE = `${VM_DESKTOP_RUN_DIRECTORY}/home`
export const VM_DESKTOP_LOG_DIRECTORY = "/var/log/outer-desktop"
export const VM_DESKTOP_INSTALL_ROOT = "/opt/outer/desktop"
export const VM_DESKTOP_RECORD_EGRESS = `${VM_DESKTOP_INSTALL_ROOT}/record-egress`
export const VM_DESKTOP_RECORD_SCREEN = `${VM_DESKTOP_INSTALL_ROOT}/record-screen`
export const VM_DESKTOP_APPLY_THEME = `${VM_DESKTOP_INSTALL_ROOT}/apply-theme`
export const VM_DESKTOP_ENVIRONMENT = {
  DISPLAY: VM_DESKTOP_DISPLAY,
  DBUS_SESSION_BUS_ADDRESS: `unix:path=${VM_DESKTOP_BUS}`,
} as const

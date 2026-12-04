export const COMPUTER_USE_PLUGIN_ID = "computer-use"
export const CUA_DRIVER_SERVER_ID = "cua-driver"
export const CUA_DRIVER_PROGRAM_ENV = "OUTER_CUA_DRIVER_PROGRAM"
export const CUA_REQUEST_PERMISSIONS_TOOL = "outer_request_permissions"
export const CUA_CHECK_PERMISSIONS_TOOL = "check_permissions"
export const CUA_SET_CONFIG_TOOL = "set_config"
export const CUA_CAPTURE_CONSENT_CODE = "direct_capture_consent_required"
export const CUA_MAX_IMAGE_DIMENSION = 1568
export const CUA_SCREENSHOT_LIMIT = {
  key: "max_image_dimension",
  value: CUA_MAX_IMAGE_DIMENSION,
} as const
export const CUA_DRIVER_PERMISSIONS = [
  { id: "accessibility", name: "Accessibility" },
  { id: "screen_recording", name: "Screen Recording" },
] as const
export type CuaDriverPermission = (typeof CUA_DRIVER_PERMISSIONS)[number]
export const CUA_DRIVER_SOCKET_DIRECTORY = "outer-computer-use"
export const CUA_DRIVER_SOCKET_PREFIX = "driver-"
export const CUA_DRIVER_SOCKET_SUFFIX = ".sock"

export function cuaDriverSocketDirectory(
  temporaryDirectory: string | undefined,
) {
  const base = temporaryDirectory?.trim() || "/tmp"
  return `${base.replace(/\/+$/u, "")}/${CUA_DRIVER_SOCKET_DIRECTORY}`
}

export function cuaDriverSocketPath(
  temporaryDirectory: string | undefined,
  ownerKey: string,
) {
  return `${cuaDriverSocketDirectory(temporaryDirectory)}/${CUA_DRIVER_SOCKET_PREFIX}${ownerKey}${CUA_DRIVER_SOCKET_SUFFIX}`
}

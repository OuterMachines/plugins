import {
  CUA_DRIVER_ENTRYPOINT,
  CUA_DRIVER_PACK_ID,
  CUA_DRIVER_QUIET_ASSIGNMENTS,
  CUA_DRIVER_QUIET_ENVIRONMENT,
} from "#computer-use/driver-pack"
import {
  CUA_MAX_IMAGE_DIMENSION,
  CUA_SCREENSHOT_LIMIT,
  CUA_SET_CONFIG_TOOL,
} from "#computer-use/driver-socket"
import {
  VM_DESKTOP_ENVIRONMENT,
  VM_DESKTOP_HOME_FILE,
  VM_DESKTOP_LOG_DIRECTORY,
  VM_DESKTOP_RUN_DIRECTORY,
} from "@outer/plugin-vm-desktop/guest"
import {
  type PluginVmSetupManifest,
  vmSetupArtifactVariablePrefix,
} from "@outer/gate/contracts/vm-setup"

const COMPUTER_USE_VM_SETUP_SECTION_ID = "driver"
const COMPUTER_USE_VM_BOOT_SECTION_ID = "driver"

export const COMPUTER_USE_VM_SOCKET = `${VM_DESKTOP_RUN_DIRECTORY}/cua-driver.sock`
export const COMPUTER_USE_VM_INSTALL_ROOT = "/opt/outer/computer-use"
const COMPUTER_USE_VM_READY_TIMEOUT_SECONDS = 30
export const COMPUTER_USE_VM_DRIVER = "/usr/local/bin/cua-driver"
const COMPUTER_USE_VM_RELEASES = `${COMPUTER_USE_VM_INSTALL_ROOT}/cua-driver`
const COMPUTER_USE_VM_RELEASE = `${COMPUTER_USE_VM_RELEASES}/current`
const CUA_DRIVER_DEFAULT_SOCKET = ".cache/cua-driver/cua-driver.sock"
export const COMPUTER_USE_VM_ENVIRONMENT = {
  ...VM_DESKTOP_ENVIRONMENT,
  ...CUA_DRIVER_QUIET_ENVIRONMENT,
} as const

const CUA_DRIVER_LINUX_PLATFORMS = {
  arm64: "linux-arm64",
  amd64: "linux-x86_64",
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const driverArtifact = vmSetupArtifactVariablePrefix(CUA_DRIVER_PACK_ID)

const driverEnvironment = Object.entries(COMPUTER_USE_VM_ENVIRONMENT).map(
  ([name, value]) => `export ${name}=${shellQuote(value)}`,
)

const verifiedFetch = [
  "computer_use_fetch() {",
  '  outer_vm_setup_fetch "$1" "$2" "$3"',
  '  actual="$(sha256sum -- "$2" | cut -d " " -f 1)"',
  '  if [ "$actual" != "$3" ]; then computer_use_fail "checksum mismatch for $1: got $actual, expected $3."; fi',
  "}",
]

const driverCommand = [
  "#!/bin/sh",
  `driver=${shellQuote(`${COMPUTER_USE_VM_RELEASE}/cua-driver`)}`,
  ...CUA_DRIVER_QUIET_ASSIGNMENTS,
  `export ${Object.keys(CUA_DRIVER_QUIET_ENVIRONMENT).join(" ")}`,
  "for argument do",
  '  case "$argument" in --socket | --socket=*) exec "$driver" "$@" ;; esac',
  "done",
  `if [ ! -r ${shellQuote(VM_DESKTOP_HOME_FILE)} ]; then exec "$driver" "$@"; fi`,
  `HOME="$(cat ${shellQuote(VM_DESKTOP_HOME_FILE)})"`,
  "export HOME",
  `owner="$(stat -c %U ${shellQuote(VM_DESKTOP_RUN_DIRECTORY)})"`,
  'if [ "$(id -u)" != 0 ] || [ "$owner" = root ]; then exec "$driver" "$@"; fi',
  'exec runuser -u "$owner" -- "$driver" "$@"',
]

const renderComputerUseVmSetupScript = () =>
  [
    'computer_use_fail() { echo "computer-use: $*" >&2; exit 1; }',
    ...verifiedFetch,
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'case "$(uname -m)" in',
    `  aarch64 | arm64) driver_platform=${shellQuote(CUA_DRIVER_LINUX_PLATFORMS.arm64)} ;;`,
    `  x86_64 | amd64) driver_platform=${shellQuote(CUA_DRIVER_LINUX_PLATFORMS.amd64)} ;;`,
    '  *) computer_use_fail "Cua Driver has no Linux build for $(uname -m)." ;;',
    "esac",
    `driver_version="\${${driverArtifact}_VERSION:?the host did not resolve the Cua Driver release}"`,
    `driver_url="\${${driverArtifact}_URL:?}"`,
    `driver_sha256="\${${driverArtifact}_SHA256:?}"`,
    'driver_root="cua-driver-rs-$driver_version-$driver_platform"',
    'case "$driver_url" in',
    '  "https://github.com/trycua/cua/releases/download/cua-driver-rs-v$driver_version/$driver_root.tar.gz") ;;',
    '  *) computer_use_fail "only the Cua Driver release for this VM is installed here, not $driver_url." ;;',
    "esac",
    `driver_directory=${shellQuote(COMPUTER_USE_VM_RELEASES)}/"$driver_version"`,
    'echo "computer-use: downloading Cua Driver $driver_version"',
    'computer_use_fetch "$driver_url" "$work/cua-driver.tar.gz" "$driver_sha256"',
    'mkdir "$work/driver"',
    'tar -xzf "$work/cua-driver.tar.gz" -C "$work/driver" --no-same-owner',
    'if [ ! -f "$work/driver/$driver_root/cua-driver" ]; then computer_use_fail "the Cua Driver release lacks $driver_root/cua-driver."; fi',
    'rm -rf "$driver_directory"',
    `install -d -m 0755 ${shellQuote(COMPUTER_USE_VM_RELEASES)}`,
    'mv "$work/driver/$driver_root" "$driver_directory"',
    `ln -sfn "$driver_directory" ${shellQuote(COMPUTER_USE_VM_RELEASE)}`,
    `rm -f ${COMPUTER_USE_VM_DRIVER}`,
    `cat >${COMPUTER_USE_VM_DRIVER} <<'OUTER_COMPUTER_USE_DRIVER'`,
    ...driverCommand,
    "OUTER_COMPUTER_USE_DRIVER",
    `chmod 0755 ${COMPUTER_USE_VM_DRIVER}`,
    "cat >/etc/profile.d/outer-computer-use.sh <<'OUTER_COMPUTER_USE_PROFILE'",
    ...driverEnvironment,
    "OUTER_COMPUTER_USE_PROFILE",
    `${CUA_DRIVER_QUIET_ASSIGNMENTS.join(" ")} ${COMPUTER_USE_VM_DRIVER} --version`,
    'echo "computer-use: Cua Driver starts when the VM boots"',
    "",
  ].join("\n")

const renderComputerUseVmBootScript = () =>
  [
    'computer_use_fail() { echo "computer-use: $*" >&2; exit 1; }',
    ...driverEnvironment,
    `log_directory=${shellQuote(VM_DESKTOP_LOG_DIRECTORY)}`,
    `socket=${shellQuote(COMPUTER_USE_VM_SOCKET)}`,
    'if ! command -v cua-driver >/dev/null 2>&1; then computer_use_fail "Cua Driver is not installed in this VM; the Computer Use VM setup section has not run."; fi',
    'desktop_user="${SUDO_USER:-root}"',
    'desktop_home="$(getent passwd "$desktop_user" | cut -d: -f6)"',
    "as_desktop() {",
    '  if [ "$desktop_user" = root ]; then "$@"; else runuser -u "$desktop_user" -- env HOME="$desktop_home" "$@"; fi',
    "}",
    'if ! as_desktop xdpyinfo >/dev/null 2>&1; then computer_use_fail "the VM Desktop plugin has not started the virtual screen."; fi',
    `as_desktop sh -c 'install -d -m 0700 "\${1%/*}" && ln -sfn "$2" "$1"' sh "$desktop_home/${CUA_DRIVER_DEFAULT_SOCKET}" "$socket" || computer_use_fail "Cua Driver's default socket could not point at $socket."`,
    'if ! pgrep -u "$desktop_user" -f "cua-driver serve --socket $socket --grant existing-profile" >/dev/null 2>&1; then',
    '  pkill -u "$desktop_user" -f "cua-driver serve --socket $socket" >/dev/null 2>&1 || true',
    '  rm -f "$socket"',
    '  if [ -f "$log_directory/cua-driver.log" ] && [ "$(wc -c <"$log_directory/cua-driver.log" 2>/dev/null || echo 0)" -gt 8388608 ] 2>/dev/null; then mv -f "$log_directory/cua-driver.log" "$log_directory/cua-driver.log.1" 2>/dev/null || true; fi',
    '  as_desktop setsid cua-driver serve --socket "$socket" --grant existing-profile </dev/null >>"$log_directory/cua-driver.log" 2>&1 &',
    "fi",
    `deadline=$((SECONDS + ${String(COMPUTER_USE_VM_READY_TIMEOUT_SECONDS)}))`,
    'until as_desktop cua-driver call --socket "$socket" get_screen_size >/dev/null 2>&1; do',
    `  if [ "$SECONDS" -ge "$deadline" ]; then computer_use_fail "Cua Driver was not ready within ${String(COMPUTER_USE_VM_READY_TIMEOUT_SECONDS)} seconds; see $log_directory."; fi`,
    "  sleep 0.2",
    "done",
    `if ! as_desktop cua-driver call --socket "$socket" ${CUA_SET_CONFIG_TOOL} ${shellQuote(JSON.stringify(CUA_SCREENSHOT_LIMIT))} >>"$log_directory/cua-driver.log" 2>&1; then echo "computer-use: Cua Driver did not take its screenshot limit of ${String(CUA_MAX_IMAGE_DIMENSION)} pixels, so a larger screenshot is resized by Outer instead; see $log_directory." >&2; fi`,
    `echo "computer-use: Cua Driver answers on $socket on display $DISPLAY for $desktop_user, screenshots at most ${String(CUA_MAX_IMAGE_DIMENSION)} pixels a side"`,
    "",
  ].join("\n")

export const computerUseVmSetup: PluginVmSetupManifest = {
  sections: [
    {
      sectionId: COMPUTER_USE_VM_SETUP_SECTION_ID,
      script: renderComputerUseVmSetupScript(),
      artifacts: [
        { packId: CUA_DRIVER_PACK_ID, entrypoint: CUA_DRIVER_ENTRYPOINT },
      ],
      tools: [{ name: "cua-driver", path: COMPUTER_USE_VM_DRIVER }],
    },
  ],
  bootSections: [
    {
      sectionId: COMPUTER_USE_VM_BOOT_SECTION_ID,
      script: renderComputerUseVmBootScript(),
    },
  ],
}

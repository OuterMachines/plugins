import {
  OPENCODE_CLAUDE_ENTRYPOINT,
  OPENCODE_CLAUDE_PACK_ID,
  OPENCODE_RIPGREP_ENTRYPOINT,
  OPENCODE_RIPGREP_PACK_ID,
  OPENCODE_RUNTIME_PACK_ENTRYPOINT,
  OPENCODE_RUNTIME_PACK_ID,
} from "#opencode/config"
import {
  OPENCODE_CLAUDE_PATH,
  OPENCODE_CLAUDE_VERSION,
  openCodeClaudePin,
} from "#opencode/claude-pack"
import {
  OPENCODE_RIPGREP_PATH,
  OPENCODE_RIPGREP_VERSION,
  openCodeRipgrepPin,
} from "#opencode/ripgrep-pack"
import { OPENCODE_EXECUTABLE_PATH } from "#opencode/runtime-pack-provision"
import { runtimePackNpmPins } from "#opencode/runtime-pack-pins"
import {
  type PluginVmSetupManifest,
  VM_SETUP_HARNESS_ROOT,
  vmSetupArtifactVariablePrefix,
} from "@outer/gate/contracts/vm-setup"

const OPENCODE_VM_SETUP_SECTION_ID = "opencode"
const OPENCODE_VM_SETUP_PLATFORMS = {
  arm64: "linux-arm64",
  x64: "linux-x64",
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const npmTarballUrl = (packageName: string, version: string) =>
  `https://registry.npmjs.org/${packageName.replace("/", "%2F")}/-/${packageName.slice(packageName.lastIndexOf("/") + 1)}-${version}.tgz`

const openCodeVmSetupPin = (architecture: "arm64" | "x64") => {
  const pinned =
    runtimePackNpmPins.platforms[OPENCODE_VM_SETUP_PLATFORMS[architecture]]
  return {
    packageName: pinned.packageName,
    packageUrl: npmTarballUrl(pinned.packageName, runtimePackNpmPins.version),
    binarySha256:
      pinned.files
        .find((file) => file.path === OPENCODE_EXECUTABLE_PATH)
        ?.sha256.slice("sha256:".length) ?? "",
    ripgrep: {
      ...openCodeRipgrepPin(OPENCODE_VM_SETUP_PLATFORMS[architecture]),
      packageUrl: npmTarballUrl(
        openCodeRipgrepPin(OPENCODE_VM_SETUP_PLATFORMS[architecture])
          .packageName,
        OPENCODE_RIPGREP_VERSION,
      ),
    },
    claude: {
      ...openCodeClaudePin(OPENCODE_VM_SETUP_PLATFORMS[architecture]),
      packageUrl: npmTarballUrl(
        openCodeClaudePin(OPENCODE_VM_SETUP_PLATFORMS[architecture])
          .packageName,
        OPENCODE_CLAUDE_VERSION,
      ),
    },
  }
}

const openCodeVmSetupInstallDirectory = `${VM_SETUP_HARNESS_ROOT}/opencode/${runtimePackNpmPins.version}`
const openCodeRipgrepVmSetupInstallDirectory = `${VM_SETUP_HARNESS_ROOT}/opencode-ripgrep/${OPENCODE_RIPGREP_VERSION}`
const openCodeClaudeVmSetupInstallDirectory = `${VM_SETUP_HARNESS_ROOT}/opencode-claude/${OPENCODE_CLAUDE_VERSION}`

const platformCase = (architecture: "arm64" | "x64", patterns: string) => {
  const pin = openCodeVmSetupPin(architecture)
  return [
    `  ${patterns})`,
    `    package_name=${shellQuote(pin.packageName)}`,
    `    package_url=${shellQuote(pin.packageUrl)}`,
    `    binary_sha256=${shellQuote(pin.binarySha256)}`,
    `    ripgrep_package=${shellQuote(pin.ripgrep.packageName)}`,
    `    ripgrep_package_url=${shellQuote(pin.ripgrep.packageUrl)}`,
    `    ripgrep_sha256=${shellQuote(pin.ripgrep.ripgrepSha256)}`,
    `    claude_package=${shellQuote(pin.claude.packageName)}`,
    `    claude_package_url=${shellQuote(pin.claude.packageUrl)}`,
    `    claude_sha256=${shellQuote(pin.claude.claudeSha256)}`,
    "    ;;",
  ]
}

const renderOpenCodeVmSetupScript = () => {
  const artifact = vmSetupArtifactVariablePrefix(OPENCODE_RUNTIME_PACK_ID)
  const ripgrep = vmSetupArtifactVariablePrefix(OPENCODE_RIPGREP_PACK_ID)
  const claude = vmSetupArtifactVariablePrefix(OPENCODE_CLAUDE_PACK_ID)
  return [
    `pinned_version=${shellQuote(runtimePackNpmPins.version)}`,
    `destination=${shellQuote(openCodeVmSetupInstallDirectory)}`,
    `ripgrep_destination=${shellQuote(openCodeRipgrepVmSetupInstallDirectory)}`,
    `claude_destination=${shellQuote(openCodeClaudeVmSetupInstallDirectory)}`,
    `version="\${${artifact}_VERSION:?the host did not resolve the OpenCode runtime pack}"`,
    `url="\${${artifact}_URL:?}"`,
    `sha256="\${${artifact}_SHA256:?}"`,
    `integrity="\${${artifact}_INTEGRITY:?the host did not provide the npm integrity}"`,
    `ripgrep_pinned_version=${shellQuote(OPENCODE_RIPGREP_VERSION)}`,
    `ripgrep_version="\${${ripgrep}_VERSION:?the host did not resolve the OpenCode ripgrep runtime pack}"`,
    `ripgrep_url="\${${ripgrep}_URL:?}"`,
    `ripgrep_tarball_sha256="\${${ripgrep}_SHA256:?}"`,
    `ripgrep_integrity="\${${ripgrep}_INTEGRITY:?the host did not provide the ripgrep npm integrity}"`,
    `claude_pinned_version=${shellQuote(OPENCODE_CLAUDE_VERSION)}`,
    `claude_version="\${${claude}_VERSION:?the host did not resolve the OpenCode Claude runtime pack}"`,
    `claude_url="\${${claude}_URL:?}"`,
    `claude_tarball_sha256="\${${claude}_SHA256:?}"`,
    `claude_integrity="\${${claude}_INTEGRITY:?the host did not provide the Claude npm integrity}"`,
    'fail() { echo "opencode: $*" >&2; exit 1; }',
    'case "$(uname -m)" in',
    ...platformCase("arm64", "aarch64 | arm64"),
    ...platformCase("x64", "x86_64 | amd64"),
    '  *) fail "OpenCode pins no Linux binary for $(uname -m)." ;;',
    "esac",
    'if [ -z "$binary_sha256" ] || [ -z "$ripgrep_sha256" ] || [ -z "$claude_sha256" ]; then',
    '  fail "the OpenCode pins carry no opencode, ripgrep or claude binary digest for $(uname -m)."',
    "fi",
    'if [ "$ripgrep_version" != "$ripgrep_pinned_version" ] || [ "$ripgrep_url" != "$ripgrep_package_url" ]; then',
    '  fail "only the ripgrep package $ripgrep_package $ripgrep_pinned_version is installed here, not $ripgrep_url."',
    "fi",
    'if [ "$claude_version" != "$claude_pinned_version" ] || [ "$claude_url" != "$claude_package_url" ]; then',
    '  fail "only the Claude package $claude_package $claude_pinned_version is installed here, not $claude_url."',
    "fi",
    'if [ "$version" != "$pinned_version" ]; then',
    '  fail "the host resolved OpenCode $version, but this plugin pins $pinned_version."',
    "fi",
    'if [ "$url" != "$package_url" ]; then',
    '  fail "only the OpenCode binary package $package_name $pinned_version is installed here, not $url."',
    "fi",
    'executable="$destination/opencode"',
    'ripgrep="$ripgrep_destination/rg"',
    'claude_executable="$claude_destination/claude"',
    'installed() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(sha256sum -- "$1" | cut -d " " -f 1)" = "$2" ]; }',
    "record() {",
    `  outer_vm_setup_record_harness ${shellQuote(OPENCODE_RUNTIME_PACK_ID)} ${shellQuote(OPENCODE_RUNTIME_PACK_ENTRYPOINT)} "$executable"`,
    `  outer_vm_setup_record_harness ${shellQuote(OPENCODE_RIPGREP_PACK_ID)} ${shellQuote(OPENCODE_RIPGREP_ENTRYPOINT)} "$ripgrep"`,
    `  outer_vm_setup_record_harness ${shellQuote(OPENCODE_CLAUDE_PACK_ID)} ${shellQuote(OPENCODE_CLAUDE_ENTRYPOINT)} "$claude_executable"`,
    "}",
    'if installed "$executable" "$binary_sha256" && installed "$ripgrep" "$ripgrep_sha256" && installed "$claude_executable" "$claude_sha256"; then',
    "  record",
    "  exit 0",
    "fi",
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'echo "opencode: downloading $package_name $pinned_version"',
    'outer_vm_setup_fetch "$url" "$work/package.tgz" "$sha256"',
    'actual="$(sha256sum -- "$work/package.tgz" | cut -d " " -f 1)"',
    'if [ "$actual" != "$sha256" ]; then',
    '  fail "checksum mismatch: the downloaded package has sha256 $actual, the host expected $sha256."',
    "fi",
    'actual_integrity="sha512-$(openssl dgst -sha512 -binary "$work/package.tgz" | openssl base64 -A)"',
    'if [ "$actual_integrity" != "$integrity" ]; then',
    '  fail "integrity mismatch: the downloaded package is $actual_integrity, the host expected $integrity."',
    "fi",
    'mkdir "$work/package"',
    `tar -xzf "$work/package.tgz" -C "$work/package" --no-same-owner -- package/${OPENCODE_EXECUTABLE_PATH}`,
    `extracted="$work/package/package/${OPENCODE_EXECUTABLE_PATH}"`,
    'if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then',
    '  fail "the package does not carry the opencode binary as a regular file."',
    "fi",
    'actual_binary="$(sha256sum -- "$extracted" | cut -d " " -f 1)"',
    'if [ "$actual_binary" != "$binary_sha256" ]; then',
    '  fail "checksum mismatch: the packaged opencode binary has sha256 $actual_binary, the plugin pins $binary_sha256."',
    "fi",
    'echo "opencode: downloading $ripgrep_package $ripgrep_pinned_version"',
    'outer_vm_setup_fetch "$ripgrep_url" "$work/ripgrep.tgz" "$ripgrep_tarball_sha256"',
    'actual="$(sha256sum -- "$work/ripgrep.tgz" | cut -d " " -f 1)"',
    'if [ "$actual" != "$ripgrep_tarball_sha256" ]; then',
    '  fail "checksum mismatch: the downloaded ripgrep package has sha256 $actual, the host expected $ripgrep_tarball_sha256."',
    "fi",
    'actual_integrity="sha512-$(openssl dgst -sha512 -binary "$work/ripgrep.tgz" | openssl base64 -A)"',
    'if [ "$actual_integrity" != "$ripgrep_integrity" ]; then',
    '  fail "integrity mismatch: the downloaded ripgrep package is $actual_integrity, the host expected $ripgrep_integrity."',
    "fi",
    'mkdir "$work/ripgrep"',
    `tar -xzf "$work/ripgrep.tgz" -C "$work/ripgrep" --no-same-owner -- package/${OPENCODE_RIPGREP_PATH}`,
    `extracted_ripgrep="$work/ripgrep/package/${OPENCODE_RIPGREP_PATH}"`,
    'if ! installed "$extracted_ripgrep" "$ripgrep_sha256"; then',
    '  fail "the ripgrep package does not carry its pinned rg as a regular file."',
    "fi",
    'echo "opencode: downloading $claude_package $claude_pinned_version"',
    'outer_vm_setup_fetch "$claude_url" "$work/claude.tgz" "$claude_tarball_sha256"',
    'actual="$(sha256sum -- "$work/claude.tgz" | cut -d " " -f 1)"',
    'if [ "$actual" != "$claude_tarball_sha256" ]; then',
    '  fail "checksum mismatch: the downloaded Claude package has sha256 $actual, the host expected $claude_tarball_sha256."',
    "fi",
    'actual_integrity="sha512-$(openssl dgst -sha512 -binary "$work/claude.tgz" | openssl base64 -A)"',
    'if [ "$actual_integrity" != "$claude_integrity" ]; then',
    '  fail "integrity mismatch: the downloaded Claude package is $actual_integrity, the host expected $claude_integrity."',
    "fi",
    'mkdir "$work/claude"',
    `tar -xzf "$work/claude.tgz" -C "$work/claude" --no-same-owner -- package/${OPENCODE_CLAUDE_PATH}`,
    `extracted_claude="$work/claude/package/${OPENCODE_CLAUDE_PATH}"`,
    'if ! installed "$extracted_claude" "$claude_sha256"; then',
    '  fail "the Claude package does not carry its pinned claude binary as a regular file."',
    "fi",
    'if [ -e "$destination" ]; then',
    '  chmod -R u+w "$destination"',
    '  rm -rf "$destination"',
    "fi",
    'install -d -m 0755 "$(dirname "$destination")"',
    'install -d -m 0755 "$destination"',
    'install -m 0555 "$extracted" "$executable"',
    'chmod 0555 "$destination"',
    'if [ -e "$ripgrep_destination" ]; then',
    '  chmod -R u+w "$ripgrep_destination"',
    '  rm -rf "$ripgrep_destination"',
    "fi",
    'install -d -m 0755 "$(dirname "$ripgrep_destination")"',
    'install -d -m 0755 "$ripgrep_destination"',
    'install -m 0555 "$extracted_ripgrep" "$ripgrep"',
    'chmod 0555 "$ripgrep_destination"',
    'if [ -e "$claude_destination" ]; then',
    '  chmod -R u+w "$claude_destination"',
    '  rm -rf "$claude_destination"',
    "fi",
    'install -d -m 0755 "$(dirname "$claude_destination")"',
    'install -d -m 0755 "$claude_destination"',
    'install -m 0555 "$extracted_claude" "$claude_executable"',
    'chmod 0555 "$claude_destination"',
    "record",
    "",
  ].join("\n")
}

export const openCodeVmSetup: PluginVmSetupManifest = {
  sections: [
    {
      sectionId: OPENCODE_VM_SETUP_SECTION_ID,
      script: renderOpenCodeVmSetupScript(),
      artifacts: [
        {
          packId: OPENCODE_RUNTIME_PACK_ID,
          entrypoint: OPENCODE_RUNTIME_PACK_ENTRYPOINT,
        },
        {
          packId: OPENCODE_RIPGREP_PACK_ID,
          entrypoint: OPENCODE_RIPGREP_ENTRYPOINT,
        },
        {
          packId: OPENCODE_CLAUDE_PACK_ID,
          entrypoint: OPENCODE_CLAUDE_ENTRYPOINT,
        },
      ],
    },
  ],
}

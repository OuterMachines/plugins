import { CLAUDE_CODE_RUNTIME_PACK_ID } from "#outer-plugin-claude/runtime-pack-provision"
import { runtimePackNpmPins } from "#outer-plugin-claude/runtime-pack-pins"
import {
  VM_SETUP_HARNESS_ROOT,
  vmSetupArtifactVariablePrefix,
  type PluginVmSetupManifest,
} from "@outer/gate/contracts/vm-setup"

const CLAUDE_VM_SETUP_SECTION_ID = "claude"
const CLAUDE_VM_SETUP_ENTRYPOINT = "claude"
const CLAUDE_VM_SETUP_PLATFORMS = {
  arm64: "linux-arm64",
  x64: "linux-x64",
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const npmTarballUrl = (packageName: string, version: string) =>
  `https://registry.npmjs.org/${packageName.replace("/", "%2F")}/-/${packageName.slice(packageName.lastIndexOf("/") + 1)}-${version}.tgz`

const claudeVmSetupPin = (architecture: "arm64" | "x64") => {
  const pinned =
    runtimePackNpmPins.platforms[CLAUDE_VM_SETUP_PLATFORMS[architecture]]
  return {
    packageName: pinned.packageName,
    packageUrl: npmTarballUrl(pinned.packageName, runtimePackNpmPins.version),
    binarySha256:
      pinned.files
        .find((file) => file.path === CLAUDE_VM_SETUP_ENTRYPOINT)
        ?.sha256.slice("sha256:".length) ?? "",
  }
}

const claudeVmSetupInstallDirectory = `${VM_SETUP_HARNESS_ROOT}/claude/${runtimePackNpmPins.version}`

const platformCase = (architecture: "arm64" | "x64", patterns: string) => {
  const pin = claudeVmSetupPin(architecture)
  return [
    `  ${patterns})`,
    `    package_name=${shellQuote(pin.packageName)}`,
    `    package_url=${shellQuote(pin.packageUrl)}`,
    `    binary_sha256=${shellQuote(pin.binarySha256)}`,
    "    ;;",
  ]
}

const renderClaudeVmSetupScript = () => {
  const artifact = vmSetupArtifactVariablePrefix(CLAUDE_CODE_RUNTIME_PACK_ID)
  return [
    `sdk_version=${shellQuote(runtimePackNpmPins.version)}`,
    `destination=${shellQuote(claudeVmSetupInstallDirectory)}`,
    `version="\${${artifact}_VERSION:?the host did not resolve the Claude runtime pack}"`,
    `url="\${${artifact}_URL:?}"`,
    `sha256="\${${artifact}_SHA256:?}"`,
    `integrity="\${${artifact}_INTEGRITY:?the host did not provide the npm integrity}"`,
    'fail() { echo "claude: $*" >&2; exit 1; }',
    'case "$(uname -m)" in',
    ...platformCase("arm64", "aarch64 | arm64"),
    ...platformCase("x64", "x86_64 | amd64"),
    '  *) fail "the Claude Agent SDK pins no Linux binary for $(uname -m)." ;;',
    "esac",
    'if [ -z "$binary_sha256" ]; then',
    '  fail "the Claude Agent SDK pins carry no claude binary digest for $(uname -m)."',
    "fi",
    'if [ "$version" != "$sdk_version" ]; then',
    '  fail "the host resolved Claude $version, but this plugin\'s Claude Agent SDK ships $sdk_version."',
    "fi",
    'if [ "$url" != "$package_url" ]; then',
    '  fail "only the Claude Agent SDK binary package $package_name $sdk_version is installed here, not $url."',
    "fi",
    'executable="$destination/claude"',
    'if [ -f "$executable" ] && [ ! -L "$executable" ] && [ "$(sha256sum -- "$executable" | cut -d " " -f 1)" = "$binary_sha256" ]; then',
    `  outer_vm_setup_record_harness ${shellQuote(CLAUDE_CODE_RUNTIME_PACK_ID)} ${shellQuote(CLAUDE_VM_SETUP_ENTRYPOINT)} "$executable"`,
    "  exit 0",
    "fi",
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'echo "claude: downloading $package_name $sdk_version"',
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
    'tar -xzf "$work/package.tgz" -C "$work/package" --no-same-owner -- package/claude',
    'extracted="$work/package/package/claude"',
    'if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then',
    '  fail "the package does not carry the claude binary as a regular file."',
    "fi",
    'actual_binary="$(sha256sum -- "$extracted" | cut -d " " -f 1)"',
    'if [ "$actual_binary" != "$binary_sha256" ]; then',
    '  fail "checksum mismatch: the packaged claude binary has sha256 $actual_binary, the Agent SDK pins $binary_sha256."',
    "fi",
    'if [ -e "$destination" ]; then',
    '  chmod -R u+w "$destination"',
    '  rm -rf "$destination"',
    "fi",
    'install -d -m 0755 "$(dirname "$destination")"',
    'install -d -m 0755 "$destination"',
    'install -m 0555 "$extracted" "$executable"',
    'chmod 0555 "$destination"',
    `outer_vm_setup_record_harness ${shellQuote(CLAUDE_CODE_RUNTIME_PACK_ID)} ${shellQuote(CLAUDE_VM_SETUP_ENTRYPOINT)} "$executable"`,
    "",
  ].join("\n")
}

export const claudeVmSetup: PluginVmSetupManifest = {
  sections: [
    {
      sectionId: CLAUDE_VM_SETUP_SECTION_ID,
      script: renderClaudeVmSetupScript(),
      artifacts: [
        {
          packId: CLAUDE_CODE_RUNTIME_PACK_ID,
          entrypoint: CLAUDE_VM_SETUP_ENTRYPOINT,
        },
      ],
    },
  ],
}

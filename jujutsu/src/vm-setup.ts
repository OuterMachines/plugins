import {
  JUJUTSU_RUNTIME_PACK_ENTRYPOINT,
  JUJUTSU_RUNTIME_PACK_ID,
  JUJUTSU_RUNTIME_PACK_VERSION,
  jujutsuLinuxAssetUrls,
} from "#outer-plugin-jujutsu/runtime-pack-provision"
import {
  VM_SETUP_HARNESS_ROOT,
  vmSetupArtifactVariablePrefix,
  type PluginVmSetupManifest,
} from "@outer/gate/contracts/vm-setup"

const JUJUTSU_VM_SETUP_SECTION_ID = "jujutsu"

const INSTALL_DIRECTORY = `${VM_SETUP_HARNESS_ROOT}/jujutsu/${JUJUTSU_RUNTIME_PACK_VERSION}`
const COMMAND_LINK = `/usr/local/bin/${JUJUTSU_RUNTIME_PACK_ENTRYPOINT}`

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const renderJujutsuVmSetupScript = () => {
  const artifact = vmSetupArtifactVariablePrefix(JUJUTSU_RUNTIME_PACK_ID)
  return [
    `pinned_version=${shellQuote(JUJUTSU_RUNTIME_PACK_VERSION)}`,
    `destination=${shellQuote(INSTALL_DIRECTORY)}`,
    `version="\${${artifact}_VERSION:?the host did not resolve the Jujutsu runtime pack}"`,
    `url="\${${artifact}_URL:?}"`,
    `sha256="\${${artifact}_SHA256:?}"`,
    'fail() { echo "jujutsu: $*" >&2; exit 1; }',
    'case "$(uname -m)" in',
    `  aarch64 | arm64) package_url=${shellQuote(jujutsuLinuxAssetUrls.arm64)} ;;`,
    `  x86_64 | amd64) package_url=${shellQuote(jujutsuLinuxAssetUrls.x64)} ;;`,
    '  *) fail "Jujutsu pins no Linux release for $(uname -m)." ;;',
    "esac",
    'if [ "$version" != "$pinned_version" ]; then',
    '  fail "the host resolved Jujutsu $version, but this plugin pins $pinned_version."',
    "fi",
    'if [ "$url" != "$package_url" ]; then',
    '  fail "only the Jujutsu release for this VM, $package_url, is installed here, not $url."',
    "fi",
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'echo "jujutsu: downloading Jujutsu $version"',
    'outer_vm_setup_fetch "$url" "$work/package.tar.gz" "$sha256"',
    'tar -xzf "$work/package.tar.gz" -C "$work" --no-same-owner -- ./jj',
    'extracted="$work/jj"',
    'if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then',
    '  fail "the release does not carry the jj binary as a regular file."',
    "fi",
    'if [ -e "$destination" ]; then',
    '  chmod -R u+w "$destination"',
    '  rm -rf "$destination"',
    "fi",
    'install -d -m 0755 "$destination"',
    'executable="$destination/jj"',
    'install -m 0555 "$extracted" "$executable"',
    'chmod 0555 "$destination"',
    `ln -sfn "$executable" ${shellQuote(COMMAND_LINK)}`,
    `outer_vm_setup_record_harness ${shellQuote(JUJUTSU_RUNTIME_PACK_ID)} ${shellQuote(JUJUTSU_RUNTIME_PACK_ENTRYPOINT)} "$executable"`,
    "",
  ].join("\n")
}

export const jujutsuVmSetup: PluginVmSetupManifest = {
  sections: [
    {
      sectionId: JUJUTSU_VM_SETUP_SECTION_ID,
      script: renderJujutsuVmSetupScript(),
      artifacts: [
        {
          packId: JUJUTSU_RUNTIME_PACK_ID,
          entrypoint: JUJUTSU_RUNTIME_PACK_ENTRYPOINT,
        },
      ],
    },
  ],
}

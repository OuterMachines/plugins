import {
  VM_SETUP_HARNESS_ROOT,
  vmSetupArtifactVariablePrefix,
  type PluginVmSetupManifest,
} from "@outer/gate/contracts/vm-setup"

const ENGINE_FILE = "ghostty-vt.wasm"

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const engineSetupScript = (engine: {
  readonly packId: string
  readonly version: string
}) => {
  const artifact = vmSetupArtifactVariablePrefix(engine.packId)
  return [
    `pinned_version=${shellQuote(engine.version)}`,
    `destination=${shellQuote(`${VM_SETUP_HARNESS_ROOT}/terminals/${engine.version}`)}`,
    `version="\${${artifact}_VERSION:?the host did not resolve the terminal engine}"`,
    `url="\${${artifact}_URL:?}"`,
    `sha256="\${${artifact}_SHA256:?}"`,
    'fail() { echo "terminals: $*" >&2; exit 1; }',
    'if [ "$version" != "$pinned_version" ]; then',
    '  fail "the host resolved the terminal engine $version, but this plugin pins $pinned_version."',
    "fi",
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'echo "terminals: downloading Ghostty\'s terminal engine $version"',
    'outer_vm_setup_fetch "$url" "$work/package.tgz" "$sha256"',
    `tar -xzf "$work/package.tgz" -C "$work" --no-same-owner -- package/dist/${ENGINE_FILE}`,
    `extracted="$work/package/dist/${ENGINE_FILE}"`,
    'if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then',
    `  fail "the package does not carry dist/${ENGINE_FILE} as a regular file."`,
    "fi",
    'if [ -e "$destination" ]; then',
    '  chmod -R u+w "$destination"',
    '  rm -rf "$destination"',
    "fi",
    'install -d -m 0755 "$destination"',
    `installed="$destination/${ENGINE_FILE}"`,
    'install -m 0444 "$extracted" "$installed"',
    'chmod 0555 "$destination"',
    `outer_vm_setup_record_harness ${shellQuote(engine.packId)} ghostty-vt "$installed"`,
    "",
  ].join("\n")
}

export const terminalsVmSetup = (engine: {
  readonly packId: string
  readonly version: string
}): PluginVmSetupManifest => ({
  sections: [
    {
      sectionId: "terminals",
      script: engineSetupScript(engine),
      artifacts: [{ packId: engine.packId, entrypoint: "ghostty-vt" }],
    },
  ],
})

import {
  VM_SETUP_HARNESS_ROOT,
  vmSetupArtifactVariablePrefix,
  type PluginVmSetupManifest,
} from "@outer/gate/contracts/vm-setup"

const CODEX_VM_SETUP_SECTION_ID = "codex"
const CODEX_VM_SETUP_ENTRYPOINT = "codex"
const CODEX_VM_SETUP_INSTALL_ROOT = `${VM_SETUP_HARNESS_ROOT}/codex`
export const CODEX_VM_SETUP_ENTRYPOINT_PATH = "bin/codex"

type CodexVmSetupMember = {
  readonly archivePath: string
  readonly path: string
  readonly executable: boolean
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const urlParts = (template: string) => {
  const placeholder = template.indexOf("{version}")
  return {
    prefix: template.slice(0, placeholder),
    suffix: template.slice(placeholder + "{version}".length),
  }
}

const renderCodexVmSetupScript = (input: {
  readonly packId: string
  readonly assetUrlTemplates: {
    readonly arm64: string
    readonly x64: string
  }
  readonly archiveRoots: {
    readonly arm64: string
    readonly x64: string
  }
  readonly entrypointPath: string
  readonly members: ReadonlyArray<CodexVmSetupMember>
}) => {
  const artifact = vmSetupArtifactVariablePrefix(input.packId)
  const arm64 = urlParts(input.assetUrlTemplates.arm64)
  const x64 = urlParts(input.assetUrlTemplates.x64)
  const members = input.members
    .filter(
      (member) =>
        /^[A-Za-z0-9._/+-]+$/u.test(member.archivePath) &&
        /^[A-Za-z0-9._/+-]+$/u.test(member.path),
    )
    .map(
      (member) =>
        `${member.archivePath} ${member.path} ${member.executable ? "0555" : "0444"}`,
    )
  return [
    `declared_members=${String(input.members.length)}`,
    `listed_members=${String(members.length)}`,
    'if [ "$declared_members" != "$listed_members" ]; then',
    '  echo "codex: the recipe lists a member path this section cannot extract." >&2',
    "  exit 1",
    "fi",
    `install_root=${shellQuote(CODEX_VM_SETUP_INSTALL_ROOT)}`,
    `entrypoint_path=${shellQuote(input.entrypointPath)}`,
    `version="\${${artifact}_VERSION:?the host did not resolve the Codex release}"`,
    `url="\${${artifact}_URL:?}"`,
    `sha256="\${${artifact}_SHA256:?}"`,
    'fail() { echo "codex: $*" >&2; exit 1; }',
    'case "$(uname -m)" in',
    "  aarch64 | arm64)",
    `    url_prefix=${shellQuote(arm64.prefix)}`,
    `    url_suffix=${shellQuote(arm64.suffix)}`,
    `    archive_root=${shellQuote(input.archiveRoots.arm64)}`,
    "    ;;",
    "  x86_64 | amd64)",
    `    url_prefix=${shellQuote(x64.prefix)}`,
    `    url_suffix=${shellQuote(x64.suffix)}`,
    `    archive_root=${shellQuote(input.archiveRoots.x64)}`,
    "    ;;",
    '  *) fail "Codex has no Linux package for $(uname -m)." ;;',
    "esac",
    'if ! printf "%s" "$version" | grep -Eq "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$"; then',
    '  fail "the host resolved an invalid Codex version $version."',
    "fi",
    'if [ "$url" != "$url_prefix$version$url_suffix" ]; then',
    '  fail "only the Codex release package for this VM is installed here, not $url."',
    "fi",
    'destination="$install_root/$version"',
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'echo "codex: downloading Codex $version"',
    'outer_vm_setup_fetch "$url" "$work/package.tar.gz" "$sha256"',
    'actual="$(sha256sum -- "$work/package.tar.gz" | cut -d " " -f 1)"',
    'if [ "$actual" != "$sha256" ]; then',
    '  fail "checksum mismatch: the downloaded package has sha256 $actual, the host resolved lists $sha256."',
    "fi",
    'tar -tzf "$work/package.tar.gz" > "$work/listing"',
    'mkdir "$work/extract" "$work/staged"',
    "while read -r archive_path member_path member_mode; do",
    '  if grep -Fxq -- "$archive_root/$archive_path" "$work/listing"; then',
    '    archive_name="$archive_root/$archive_path"',
    '  elif grep -Fxq -- "./$archive_root/$archive_path" "$work/listing"; then',
    '    archive_name="./$archive_root/$archive_path"',
    "  else",
    '    fail "the release package lacks the member $archive_path."',
    "  fi",
    '  tar -xzf "$work/package.tar.gz" -C "$work/extract" --no-same-owner -- "$archive_name"',
    '  extracted="$work/extract/$archive_root/$archive_path"',
    '  if [ ! -f "$extracted" ] || [ -L "$extracted" ]; then',
    '    fail "the release member $archive_path is not a regular file."',
    "  fi",
    '  mkdir -p "$work/staged/$(dirname "$member_path")"',
    '  install -m "$member_mode" "$extracted" "$work/staged/$member_path"',
    "done <<'OUTER_CODEX_MEMBERS'",
    ...members,
    "OUTER_CODEX_MEMBERS",
    'if [ -e "$destination" ]; then',
    '  chmod -R u+w "$destination"',
    '  rm -rf "$destination"',
    "fi",
    'install -d -m 0755 "$install_root"',
    'mv "$work/staged" "$destination"',
    'find "$destination" -type d -exec chmod 0555 {} +',
    `outer_vm_setup_record_harness ${shellQuote(input.packId)} ${shellQuote(CODEX_VM_SETUP_ENTRYPOINT)} "$destination/$entrypoint_path"`,
    "",
  ].join("\n")
}

export const codexVmSetup = (input: {
  readonly packId: string
  readonly assetUrlTemplates: {
    readonly arm64: string
    readonly x64: string
  }
  readonly archiveRoots: {
    readonly arm64: string
    readonly x64: string
  }
  readonly entrypointPath: string
  readonly members: ReadonlyArray<CodexVmSetupMember>
}): PluginVmSetupManifest => ({
  sections: [
    {
      sectionId: CODEX_VM_SETUP_SECTION_ID,
      script: renderCodexVmSetupScript(input),
      artifacts: [
        { packId: input.packId, entrypoint: CODEX_VM_SETUP_ENTRYPOINT },
      ],
    },
  ],
})

import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import {
  VM_BASE_TOOLS_UBUNTU_PACKAGES,
  vmBaseToolsImageCommands,
} from "@outer/services/place"
import { canonicalJson } from "@outer/utils/canonical-json"
import { digestText } from "#apple-virtualization/digest"
import { Effect } from "effect"
import {
  APPLE_LINUX_ATTACHED_DISK_MOUNT,
  APPLE_LINUX_GUEST_EXEC_STATE_PATH,
  APPLE_VIRTUALIZATION_EXEC_SERVER_PORT,
} from "#apple-virtualization/guest-profiles"
import {
  APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
  appleVirtualizationLinuxGuestRuntimePacks,
} from "#apple-virtualization/guest-runtime-packs"
import { APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES } from "#apple-virtualization/helper-protocol"
import {
  APPLE_LINUX_BUILD_IMAGE,
  APPLE_LINUX_UBUNTU_SNAPSHOT,
  APPLE_LINUX_UBUNTU_CODENAME,
  APPLE_LINUX_UBUNTU_COMPONENTS,
  APPLE_LINUX_UBUNTU_ROOT,
  APPLE_LINUX_UBUNTU_SUITES,
  AppleLinuxBuildInputsError,
  type AppleLinuxBuildInputs,
  appleLinuxDebianPackageName,
  verifyAppleLinuxBuildInputs,
} from "#apple-virtualization/linux-template-build-inputs"
import type {
  AppleVirtualizationTemplateArtifact,
  AppleVirtualizationTemplateDraft,
} from "#apple-virtualization/template"
import {
  APPLE_ATTACHED_EXEC_SERVER,
  VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION,
} from "#apple-virtualization/template"

export const VIRTUALIZATION_TEMPLATE_BASE_SCHEMA_VERSION =
  "outer-virtualization-template-base.v1" as const

export const APPLE_LINUX_TEMPLATE_ID_PREFIX =
  "outer.apple-virtualization.linux-aarch64.ubuntu-24.04"
export const APPLE_LINUX_TEMPLATE_ROOTFS_BYTES = 8 * 1_024 * 1_024 * 1_024

export const APPLE_LINUX_TEMPLATE_PACKAGES = [
  "apt",
  "bash",
  "ca-certificates",
  "kmod",
  "iproute2",
  "udhcpc",
  "linux-image-virtual",
  ...VM_BASE_TOOLS_UBUNTU_PACKAGES,
] as const

export const APPLE_LINUX_BUILDER_PACKAGES = [
  "mmdebstrap",
  "e2fsprogs",
  "xz-utils",
] as const

export const APPLE_LINUX_TEMPLATE_EXCLUDED_PACKAGES = [
  "systemd-sysv",
  "snapd",
  "docker.io",
  "tailscale",
  "nginx",
  "mitmproxy",
  "ubuntu-server",
  "ubuntu-standard",
  "unminimize",
] as const

export const APPLE_LINUX_TEMPLATE_KERNEL_MODULES = [
  "vmw_vsock_virtio_transport",
  "overlay",
  "virtiofs",
  "autofs4",
  "virtio_net",
] as const

export const APPLE_LINUX_GUEST_DHCP_EVENT_PATH = "/usr/lib/outer/dhcp-event"

export const APPLE_LINUX_GUEST_DHCP_EVENT_SCRIPT = [
  "#!/bin/sh",
  'case "$1" in',
  "deconfig)",
  '  ip -4 addr flush dev "$interface" 2>/dev/null || true',
  '  ip link set "$interface" up 2>/dev/null || true',
  "  ;;",
  "bound|renew)",
  '  ip -4 addr show dev "$interface" | grep -q "inet $ip/" || ip -4 addr flush dev "$interface" 2>/dev/null || true',
  '  ip -4 addr replace "$ip/${mask:-24}" dev "$interface"',
  '  for gateway in $router; do ip -4 route replace default via "$gateway" dev "$interface"; break; done',
  '  if [ -n "$dns" ]; then',
  "    resolv=/etc/resolv.conf.outer",
  '    : > "$resolv"',
  '    if [ -n "$domain" ]; then echo "search $domain" >> "$resolv"; fi',
  '    for server in $dns; do echo "nameserver $server" >> "$resolv"; done',
  '    mv -f "$resolv" /etc/resolv.conf',
  "  fi",
  "  ;;",
  "esac",
  "exit 0",
  "",
].join("\n")

export const APPLE_LINUX_GUEST_INIT_SCRIPT = [
  "#!/bin/sh",
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "export LANG=C.UTF-8",
  "mount -t proc proc /proc 2>/dev/null || true",
  "mount -t sysfs sys /sys 2>/dev/null || true",
  "mount -t devtmpfs dev /dev 2>/dev/null || true",
  "[ -e /dev/fd ] || ln -s /proc/self/fd /dev/fd",
  "[ -e /dev/stdin ] || ln -s /proc/self/fd/0 /dev/stdin",
  "[ -e /dev/stdout ] || ln -s /proc/self/fd/1 /dev/stdout",
  "[ -e /dev/stderr ] || ln -s /proc/self/fd/2 /dev/stderr",
  "mkdir -p /dev/pts /dev/shm",
  "mount -t devpts -o gid=5,mode=0620,ptmxmode=0666 devpts /dev/pts 2>/dev/null || true",
  "mount -t tmpfs -o mode=1777,nosuid,nodev shm /dev/shm 2>/dev/null || true",
  "mount -o remount,rw / || true",
  "modprobe vmw_vsock_virtio_transport 2>/dev/null || true",
  "modprobe overlay 2>/dev/null || true",
  "ip link set lo up 2>/dev/null || true",
  "modprobe virtio_net 2>/dev/null || true",
  `for link in /sys/class/net/*; do name="\${link##*/}"; [ "$name" = lo ] && continue; ip link set "$name" up 2>/dev/null || true; udhcpc -b -t 5 -T 1 -A 5 -i "$name" -s ${APPLE_LINUX_GUEST_DHCP_EVENT_PATH} >/dev/null 2>&1 || true; done`,
  "mkdir -p /var/lib/outer",
  "chmod 0700 /var/lib/outer",
  'generation=""',
  'machine=""',
  'for arg in $(cat /proc/cmdline); do case "$arg" in outer.generation=*) generation="${arg#outer.generation=}";; outer.machine=*) machine="${arg#outer.machine=}";; esac; done',
  'if [ -n "$generation" ]; then scope="g${generation}${machine:+-$machine}"; else scope=""; fi',
  'if [ -n "$scope" ]; then scope_args="--fence-scope $scope"; else scope_args=""; fi',
  `mkdir -p ${APPLE_LINUX_ATTACHED_DISK_MOUNT}`,
  `if ! mount -t ext4 -o ro /dev/vdb ${APPLE_LINUX_ATTACHED_DISK_MOUNT} 2>/dev/null; then echo "outer: this VM has no read-only Outer disk attached, so it cannot start Outer's exec server; the Gateway attaches one to every Linux VM it starts." > /dev/console; sync; echo o > /proc/sysrq-trigger; sleep 30; fi`,
  `set -- ${APPLE_LINUX_ATTACHED_DISK_MOUNT}/*/exec-server/outer-exec-server`,
  'if [ "$#" -ne 1 ] || [ ! -x "$1" ]; then echo "outer: the attached Outer disk holds no single exec server." > /dev/console; sync; echo o > /proc/sysrq-trigger; sleep 30; fi',
  'attached="${1%/exec-server/outer-exec-server}"',
  `exec "$1" --cid 4294967295 --port ${String(APPLE_VIRTUALIZATION_EXEC_SERVER_PORT)} --state-path ${APPLE_LINUX_GUEST_EXEC_STATE_PATH} --max-frame-bytes ${String(APPLE_VIRTUALIZATION_EXEC_FRAME_MAX_BYTES)} $scope_args --attached-root "$attached"`,
  "",
].join("\n")

const KEYRING = "/usr/share/keyrings/ubuntu-archive-keyring.gpg"
const INPUTS = "/inputs"
const APT_OPTIONS = [
  'Acquire::Languages "none";',
  'Acquire::By-Hash "no";',
  'Acquire::CompressionTypes::Order { "gz"; };',
  'APT::Install-Recommends "false";',
  'APT::Sandbox::User "root";',
] as const
const DPKG_EXCLUDES = [
  "path-exclude=/usr/share/man/*",
  "path-exclude=/usr/share/info/*",
  "path-exclude=/usr/share/lintian/*",
  "path-exclude=/usr/share/doc/*",
  "path-include=/usr/share/doc/*/copyright",
  "path-exclude=/usr/share/locale/*",
  "path-include=/usr/share/locale/locale.alias",
] as const

export const APPLE_LINUX_TEMPLATE_SOURCE_DATE_EPOCH =
  Date.parse(
    APPLE_LINUX_UBUNTU_SNAPSHOT.replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u,
      "$1-$2-$3T$4:$5:$6Z",
    ),
  ) / 1000

const appleLinuxTemplateDiskIdHex = createHash("sha256")
  .update(
    JSON.stringify({
      image: APPLE_LINUX_BUILD_IMAGE,
      snapshot: APPLE_LINUX_UBUNTU_SNAPSHOT,
      codename: APPLE_LINUX_UBUNTU_CODENAME,
      packages: APPLE_LINUX_TEMPLATE_PACKAGES,
      rootfsBytes: APPLE_LINUX_TEMPLATE_ROOTFS_BYTES,
    }),
  )
  .digest("hex")

export const APPLE_LINUX_TEMPLATE_DISK_ID = [
  appleLinuxTemplateDiskIdHex.slice(0, 8),
  appleLinuxTemplateDiskIdHex.slice(8, 12),
  appleLinuxTemplateDiskIdHex.slice(12, 16),
  appleLinuxTemplateDiskIdHex.slice(16, 20),
  appleLinuxTemplateDiskIdHex.slice(20, 32),
].join("-")

const APPLE_LINUX_TEMPLATE_INODE_TIMES_SCRIPT = [
  'dumpe2fs /out/base.img 2>/dev/null | awk -v epoch="$SOURCE_DATE_EPOCH" \'',
  "/^Inode count:/ { count = $3 }",
  '/Free inodes: / { sub(/.*Free inodes: /, ""); n = split($0, ranges, ", "); for (i = 1; i <= n; i++) { if (ranges[i] == "") continue; split(ranges[i], bounds, "-"); low = bounds[1]; high = bounds[2] == "" ? bounds[1] : bounds[2]; for (j = low; j <= high; j++) free[j] = 1 } }',
  'END { for (k = 1; k <= count; k++) if (!(k in free)) printf "sif <%d> ctime @%d\\n", k, epoch }\' > /tmp/inode-times',
  "test -s /tmp/inode-times",
  'E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" debugfs -w -f /tmp/inode-times /out/base.img >/dev/null 2>&1',
  "e2fsck -fn /out/base.img >/dev/null",
].join("\n")

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const snapshotSource = (suite: string, scheme: "file" | "copy") =>
  `deb [signed-by=${KEYRING}] ${scheme}://${INPUTS}/${APPLE_LINUX_UBUNTU_ROOT} ${suite} ${APPLE_LINUX_UBUNTU_COMPONENTS.join(" ")}`

export const APPLE_LINUX_TEMPLATE_BUILD_SCRIPT = [
  "set -eu",
  "export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8",
  `export SOURCE_DATE_EPOCH=${String(APPLE_LINUX_TEMPLATE_SOURCE_DATE_EPOCH)}`,
  `test -f ${KEYRING}`,
  "rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*",
  `printf '%s\\n' ${APPLE_LINUX_UBUNTU_SUITES.map((suite) => shellQuote(snapshotSource(suite, "file"))).join(" ")} > /etc/apt/sources.list.d/outer-inputs.list`,
  `printf '%s\\n' ${APT_OPTIONS.map(shellQuote).join(" ")} > /etc/apt/apt.conf.d/99outer-offline`,
  "apt-get -qq update",
  `apt-get -qq install -y ${APPLE_LINUX_BUILDER_PACKAGES.join(" ")} >/dev/null`,
  [
    "mmdebstrap --quiet --mode=root --variant=minbase --format=directory",
    ...APT_OPTIONS.map((option) => `--aptopt=${shellQuote(option)}`),
    ...DPKG_EXCLUDES.map((option) => `--dpkgopt=${shellQuote(option)}`),
    `--include=${APPLE_LINUX_TEMPLATE_PACKAGES.join(",")}`,
    `${APPLE_LINUX_UBUNTU_CODENAME} /rootfs`,
    ...APPLE_LINUX_UBUNTU_SUITES.map((suite) =>
      shellQuote(snapshotSource(suite, "copy")),
    ),
  ].join(" "),
  `chroot /rootfs dpkg-query -W ${APPLE_LINUX_TEMPLATE_PACKAGES.join(" ")} >/dev/null`,
  `for excluded in ${APPLE_LINUX_TEMPLATE_EXCLUDED_PACKAGES.join(" ")}; do if chroot /rootfs dpkg-query -W -f='\${db:Status-Abbrev}' "$excluded" 2>/dev/null | grep -q '^ii'; then echo "excluded package $excluded is installed" >&2; exit 1; fi; done`,
  "printf 'LANG=C.UTF-8\\n' > /rootfs/etc/default/locale",
  "chroot /rootfs locale -a | grep -qx C.utf8",
  "rm -f /rootfs/etc/apt/sources.list /rootfs/etc/apt/sources.list.d/* /rootfs/etc/apt/apt.conf.d/99mmdebstrap",
  `printf 'Types: deb\\nURIs: http://ports.ubuntu.com/ubuntu-ports/\\nSuites: ${APPLE_LINUX_UBUNTU_SUITES.join(" ")}\\nComponents: main restricted universe multiverse\\nSigned-By: ${KEYRING}\\n' > /rootfs/etc/apt/sources.list.d/ubuntu.sources`,
  ...vmBaseToolsImageCommands({
    inputsRoot: INPUTS,
    architecture: "arm64",
    rootfs: "/rootfs",
  }),
  "printf 'outer\\n' > /rootfs/etc/hostname",
  "printf '127.0.0.1 localhost\\n::1 localhost ip6-localhost ip6-loopback\\n' > /rootfs/etc/hosts",
  "if [ -e /rootfs/etc/machine-id ]; then : > /rootfs/etc/machine-id; fi",
  "test -x /rootfs/usr/bin/bash",
  "test -s /rootfs/etc/ssl/certs/ca-certificates.crt",
  "chroot /rootfs /usr/bin/openssl version >/dev/null",
  "chroot /rootfs /usr/bin/bash -c 'command -v apt-get && command -v ip && command -v modprobe' >/dev/null",
  "test -x /rootfs/usr/lib/apt/apt-helper",
  "set -- /rootfs/boot/vmlinuz-*-generic",
  'test "$#" -eq 1',
  'test -f "$1"',
  'kernel_version="${1#/rootfs/boot/vmlinuz-}"',
  'test -f "/rootfs/lib/modules/$kernel_version/modules.dep"',
  `for module in ${APPLE_LINUX_TEMPLATE_KERNEL_MODULES.join(" ")}; do chroot /rootfs modinfo -k "$kernel_version" "$module" >/dev/null; done`,
  'cp "$1" /out/vmlinuz.packaged',
  "mkdir -p /rootfs/usr/sbin /rootfs/var/lib/outer /rootfs/proc /rootfs/sys /rootfs/dev",
  "rm -f /rootfs/sbin/init",
  "install -m 0755 /staging/init /rootfs/sbin/init",
  "cmp /staging/init /rootfs/sbin/init",
  "mkdir -p /rootfs/usr/lib/outer",
  `install -m 0755 /staging/dhcp-event /rootfs${APPLE_LINUX_GUEST_DHCP_EVENT_PATH}`,
  `cmp /staging/dhcp-event /rootfs${APPLE_LINUX_GUEST_DHCP_EVENT_PATH}`,
  "chroot /rootfs sh -c 'command -v udhcpc' >/dev/null",
  "rm -f /out/base.img",
  'find /rootfs -xdev -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +',
  `E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" mkfs.ext4 -q -F -d /rootfs -L outer-guest -U ${APPLE_LINUX_TEMPLATE_DISK_ID} -E hash_seed=${APPLE_LINUX_TEMPLATE_DISK_ID} /out/base.img ${String(APPLE_LINUX_TEMPLATE_ROOTFS_BYTES / 1_048_576)}M`,
  APPLE_LINUX_TEMPLATE_INODE_TIMES_SCRIPT,
  'touch -d "@$SOURCE_DATE_EPOCH" /out/base.img /out/vmlinuz.packaged',
  "chmod 0644 /out/vmlinuz.packaged /out/base.img",
  "",
].join("\n")

export const APPLE_LINUX_TEMPLATE_KERNEL_COMMAND_LINE =
  "console=hvc0 root=/dev/vda rootfstype=ext4 rw quiet"

export function requireAppleLinuxTemplatePackages(
  inputs: AppleLinuxBuildInputs,
) {
  const present = new Set(
    inputs.packages.map((file) => appleLinuxDebianPackageName(file.path)),
  )
  const missing = [
    ...new Set([
      ...APPLE_LINUX_TEMPLATE_PACKAGES,
      ...APPLE_LINUX_BUILDER_PACKAGES,
    ]),
  ].filter((name) => !present.has(name))
  return missing.length === 0
    ? Effect.succeed(inputs)
    : Effect.fail(
        new AppleLinuxBuildInputsError({
          message: `The pinned Linux build inputs lack required packages: ${missing.join(", ")}.`,
        }),
      )
}

export function verifyAppleLinuxTemplateBuildInputs(inputsRoot: string) {
  return verifyAppleLinuxBuildInputs(inputsRoot).pipe(
    Effect.flatMap(requireAppleLinuxTemplatePackages),
  )
}

export function appleLinuxTemplateBaseFingerprint(input: {
  readonly buildInputs: unknown
  readonly kernelDigest: string
}) {
  return digestText(
    canonicalJson({
      schemaVersion: VIRTUALIZATION_TEMPLATE_BASE_SCHEMA_VERSION,
      buildInputs: input.buildInputs,
      kernelDigest: input.kernelDigest,
      kernelCommandLine: APPLE_LINUX_TEMPLATE_KERNEL_COMMAND_LINE,
      rootfsBytes: APPLE_LINUX_TEMPLATE_ROOTFS_BYTES,
      packages: APPLE_LINUX_TEMPLATE_PACKAGES,
      builderPackages: APPLE_LINUX_BUILDER_PACKAGES,
      excludedPackages: APPLE_LINUX_TEMPLATE_EXCLUDED_PACKAGES,
      kernelModules: APPLE_LINUX_TEMPLATE_KERNEL_MODULES,
      initScript: APPLE_LINUX_GUEST_INIT_SCRIPT,
      dhcpEventScript: APPLE_LINUX_GUEST_DHCP_EVENT_SCRIPT,
      buildScript: APPLE_LINUX_TEMPLATE_BUILD_SCRIPT,
      guestRuntimePacks: appleVirtualizationLinuxGuestRuntimePacks,
      capabilities: [APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL],
    }),
  )
}

export function makeAppleLinuxTemplateDraft(input: {
  readonly baseFingerprint: string
  readonly baseDisk: AppleVirtualizationTemplateArtifact
  readonly kernel: AppleVirtualizationTemplateArtifact
}): AppleVirtualizationTemplateDraft {
  return {
    schemaVersion: VIRTUALIZATION_TEMPLATE_SCHEMA_VERSION,
    templateId: `${APPLE_LINUX_TEMPLATE_ID_PREFIX}.${input.baseFingerprint.replace(/^sha256:/u, "").slice(0, 16)}`,
    guest: { platform: "linux", architecture: "aarch64" },
    artifacts: {
      baseDisk: input.baseDisk,
      kernel: input.kernel,
      initialRamdisk: null,
    },
    kernelCommandLine: APPLE_LINUX_TEMPLATE_KERNEL_COMMAND_LINE,
    baseFingerprint: input.baseFingerprint,
    guestRuntimePacks: appleVirtualizationLinuxGuestRuntimePacks,
    execPackCache: APPLE_VIRTUALIZATION_EXEC_PACK_CACHE_PROTOCOL,
    attachedExecServer: APPLE_ATTACHED_EXEC_SERVER,
    sealedAtEpochMs: APPLE_LINUX_TEMPLATE_SOURCE_DATE_EPOCH * 1000,
  }
}

const ZBOOT_MAGIC = "zimg"
const ARM64_IMAGE_MAGIC = "ARMd"

const kernelError = (message: string) =>
  new AppleLinuxBuildInputsError({ message })

const gunzipKernel = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new Uint8Array(gunzipSync(bytes)),
    catch: () => kernelError("The packaged kernel is not valid gzip data."),
  })

export function extractAppleLinuxKernelImage(packaged: Uint8Array) {
  return Effect.gen(function* () {
    const unwrapped =
      packaged[0] === 0x1f && packaged[1] === 0x8b
        ? yield* gunzipKernel(packaged)
        : packaged
    const decoder = new TextDecoder()
    const image =
      unwrapped[0] === 0x4d &&
      unwrapped[1] === 0x5a &&
      decoder.decode(unwrapped.subarray(4, 8)) === ZBOOT_MAGIC
        ? yield* Effect.gen(function* () {
            const view = new DataView(
              unwrapped.buffer,
              unwrapped.byteOffset,
              unwrapped.byteLength,
            )
            const payloadOffset = view.getUint32(8, true)
            const payloadSize = view.getUint32(12, true)
            const compression = decoder
              .decode(unwrapped.subarray(16, 36))
              .replaceAll("\u0000", "")
            if (compression !== "gzip")
              return yield* Effect.fail(
                kernelError(`Unsupported zboot compression: ${compression}.`),
              )
            return yield* gunzipKernel(
              unwrapped.subarray(payloadOffset, payloadOffset + payloadSize),
            )
          })
        : unwrapped
    if (
      image.byteLength < 64 ||
      decoder.decode(image.subarray(56, 60)) !== ARM64_IMAGE_MAGIC
    )
      return yield* Effect.fail(
        kernelError(
          "The packaged kernel does not unwrap to an uncompressed ARM64 Image.",
        ),
      )
    return image
  })
}

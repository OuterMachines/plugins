import { vmBaseToolsImageCommands } from "@outer/services/place"
import { CryptoHasher } from "bun"
import { dlopen, FFIType } from "bun:ffi"
import { open } from "node:fs/promises"
import { VM_GUEST_ATTACHED_ROOT } from "@outer/gate/contracts/vm-setup"
import {
  Context,
  Config,
  Effect,
  FileSystem,
  Path,
  Schema,
  Stream,
} from "effect"
import {
  captureProcessSpawner,
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeHostProcessEnvironment } from "@outer/process-environment/host"
import {
  MANAGED_GUEST_BUILDER_PACKAGES,
  MANAGED_GUEST_EXCLUDED_PACKAGES,
  MANAGED_GUEST_IMAGE_PACKAGES,
  MANAGED_GUEST_UBUNTU_CODENAME,
  MANAGED_GUEST_UBUNTU_COMPONENTS,
  MANAGED_GUEST_UBUNTU_KEYRING,
  MANAGED_GUEST_UBUNTU_ROOT,
  MANAGED_GUEST_UBUNTU_SNAPSHOT,
  MANAGED_GUEST_UBUNTU_SUITES,
  managedGuestDebianArchitecture,
  verifyManagedGuestBuildInputs,
  type ManagedGuestArchitecture,
} from "#firecracker/managed-guest-inputs"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION =
  "outer.firecracker-managed-guest-image.v5" as const

export const MANAGED_GUEST_BUILDER_IMAGE =
  "ubuntu@sha256:008173c23f95b170204355c12626cb5a965d779a7e1283b09e9cffbb1bf33ca3"
export const MANAGED_GUEST_IMAGE_BYTES = 4_294_967_296
const MANAGED_GUEST_KERNEL_SOURCE =
  "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.13"

export const MANAGED_GUEST_INPUTS = {
  arm64: {
    platform: "linux/arm64",
    kernel: {
      url: `${MANAGED_GUEST_KERNEL_SOURCE}/aarch64/vmlinux-6.1.141`,
      sha256:
        "sha256:69aa3308219ec1a070bc9a8e7f80c3b34056fed8ae05efb44e55f73b31adde44",
      bytes: 16_837_120,
    },
  },
  x64: {
    platform: "linux/amd64",
    kernel: {
      url: `${MANAGED_GUEST_KERNEL_SOURCE}/x86_64/vmlinux-6.1.141`,
      sha256:
        "sha256:b36a4a1b10f33b9cfdcde3d1a787d9c090556a3edb211cd06d1f3f9a6c7e8724",
      bytes: 41_865_904,
    },
  },
} as const

export const managedGuestInputs = (architecture: ManagedGuestArchitecture) =>
  MANAGED_GUEST_INPUTS[architecture]

const absolutePath = Schema.String.check(Schema.isPattern(/^\/[^\0\r\n,:]+$/u))
const digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))
export const ManagedGuestImageRequestSchema = Schema.Struct({
  inputsRoot: absolutePath,
  kernelPath: absolutePath,
  outputRoot: absolutePath,
  builderExecutable: absolutePath,
})
type ManagedGuestImageRequest = Schema.Schema.Type<
  typeof ManagedGuestImageRequestSchema
>
export class ManagedGuestImageError extends Schema.TaggedError<ManagedGuestImageError>()(
  "ManagedGuestImageError",
  {
    code: Schema.Literals([
      "invalid_input",
      "input_changed",
      "runtime_mismatch",
      "output_exists",
      "builder_failed",
      "deadline",
      "invalid_output",
      "io",
    ]),
    message: Schema.String,
    diagnostics: Schema.optional(
      Schema.String.check(Schema.isMaxLength(65536)),
    ),
  },
) {}
const refused = (code: ManagedGuestImageError["code"], message: string) =>
  new ManagedGuestImageError({ code, message })
const io = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() =>
      refused(
        "io",
        "Managed image filesystem or cryptographic operation failed.",
      ),
    ),
  )

export const MANAGED_GUEST_SETUP_BOOT_ARGUMENT = "outer.setup=1"
const MANAGED_GUEST_ATTACHED_EXEC_SERVER =
  "outer.attached-exec-server.v1" as const

const MANAGED_GUEST_SOURCE_DATE_EPOCH =
  Date.parse(
    MANAGED_GUEST_UBUNTU_SNAPSHOT.replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u,
      "$1-$2-$3T$4:$5:$6Z",
    ),
  ) / 1000

const managedGuestDiskId = (architecture: ManagedGuestArchitecture) => {
  const hex = new CryptoHasher("sha256")
    .update(
      JSON.stringify({
        builderImage: MANAGED_GUEST_BUILDER_IMAGE,
        snapshot: MANAGED_GUEST_UBUNTU_SNAPSHOT,
        codename: MANAGED_GUEST_UBUNTU_CODENAME,
        packages: MANAGED_GUEST_IMAGE_PACKAGES,
        architecture,
        bytes: MANAGED_GUEST_IMAGE_BYTES,
      }),
    )
    .digest("hex")
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-")
}

const MANAGED_GUEST_INODE_TIMES_SCRIPT = [
  'dumpe2fs /out/rootfs.ext4 2>/dev/null | awk -v epoch="$SOURCE_DATE_EPOCH" \'',
  "/^Inode count:/ { count = $3 }",
  '/Free inodes: / { sub(/.*Free inodes: /, ""); n = split($0, ranges, ", "); for (i = 1; i <= n; i++) { if (ranges[i] == "") continue; split(ranges[i], bounds, "-"); low = bounds[1]; high = bounds[2] == "" ? bounds[1] : bounds[2]; for (j = low; j <= high; j++) free[j] = 1 } }',
  'END { for (k = 1; k <= count; k++) if (!(k in free)) printf "sif <%d> ctime @%d\\n", k, epoch }\' > /tmp/inode-times',
  "test -s /tmp/inode-times",
  'E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" debugfs -w -f /tmp/inode-times /out/rootfs.ext4 >/dev/null 2>&1',
].join("\n")

const MANAGED_GUEST_GENERATION_SCRIPT = [
  'generation=""',
  'setup=""',
  "for argument in $(cat /proc/cmdline); do",
  '  case "$argument" in',
  '    outer.generation=*) [ -z "$generation" ] || exit 64; generation="${argument#outer.generation=}";;',
  `    ${MANAGED_GUEST_SETUP_BOOT_ARGUMENT}) setup="-setup";;`,
  "  esac",
  "done",
  'case "$generation" in ""|0*|*[!0-9]*) exit 64;; esac',
  '[ "${#generation}" -le 16 ] || exit 64',
  'if [ "${#generation}" -eq 16 ]; then [ "$generation" -le 9007199254740991 ] || exit 64; fi',
  'scope="g$generation$setup"',
].join("\n")

export const MANAGED_GUEST_INIT = [
  "#!/bin/sh",
  "set -eu",
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "export LANG=C.UTF-8",
  "mount -t proc proc /proc",
  "mount -t sysfs sysfs /sys",
  'if ! awk \'$2 == "/dev" && $3 == "devtmpfs" { mounted=1 } END { exit mounted ? 0 : 1 }\' /proc/mounts; then mount -t devtmpfs devtmpfs /dev; fi',
  "[ -e /dev/fd ] || ln -s /proc/self/fd /dev/fd",
  "[ -e /dev/stdin ] || ln -s /proc/self/fd/0 /dev/stdin",
  "[ -e /dev/stdout ] || ln -s /proc/self/fd/1 /dev/stdout",
  "[ -e /dev/stderr ] || ln -s /proc/self/fd/2 /dev/stderr",
  "mkdir -p /dev/pts /dev/shm",
  "mount -t devpts -o gid=5,mode=0620,ptmxmode=0666 devpts /dev/pts",
  "mount -t tmpfs -o mode=1777,nosuid,nodev shm /dev/shm",
  "mount -o remount,rw /",
  "ip link set lo up",
  MANAGED_GUEST_GENERATION_SCRIPT,
  "mkdir -p /var/lib/outer /tmp",
  "chmod 0700 /var/lib/outer",
  "chmod 1777 /tmp",
  `mkdir -p ${VM_GUEST_ATTACHED_ROOT}`,
  `if ! mount -t ext4 -o ro /dev/vdb ${VM_GUEST_ATTACHED_ROOT}; then echo "outer: this VM has no read-only Outer drive attached, so it cannot start Outer's exec server; the Firecracker broker attaches one to every VM it starts." > /dev/console; exit 1; fi`,
  `set -- ${VM_GUEST_ATTACHED_ROOT}/*/exec-server/outer-exec-server`,
  'if [ "$#" -ne 1 ] || [ ! -x "$1" ]; then echo "outer: the attached Outer drive holds no single exec server." > /dev/console; exit 1; fi',
  'attached="${1%/exec-server/outer-exec-server}"',
  'exec "$1" --cid 4294967295 --port 5002 --state-path /var/lib/outer/exec-fence.json --max-frame-bytes 1048576 --fence-scope "$scope" --attached-root "$attached"',
  "",
].join("\n")

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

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

const snapshotSource = (
  architecture: ManagedGuestArchitecture,
  suite: string,
  scheme: "file" | "copy",
) =>
  `deb [arch=${managedGuestDebianArchitecture(architecture)} signed-by=${MANAGED_GUEST_UBUNTU_KEYRING}] ${scheme}:///ubuntu-inputs/${MANAGED_GUEST_UBUNTU_ROOT} ${suite} ${MANAGED_GUEST_UBUNTU_COMPONENTS.join(" ")}`

const managedGuestBuildScript = (architecture: ManagedGuestArchitecture) =>
  [
    "set -eu",
    "umask 022",
    "export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8",
    `export SOURCE_DATE_EPOCH=${String(MANAGED_GUEST_SOURCE_DATE_EPOCH)}`,
    "ln -sfn bash /usr/bin/sh",
    `test -f ${MANAGED_GUEST_UBUNTU_KEYRING}`,
    "rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*",
    `printf '%s\\n' ${MANAGED_GUEST_UBUNTU_SUITES.map((suite) => shellQuote(snapshotSource(architecture, suite, "file"))).join(" ")} > /etc/apt/sources.list.d/outer-inputs.list`,
    `printf '%s\\n' ${APT_OPTIONS.map(shellQuote).join(" ")} > /etc/apt/apt.conf.d/99outer-offline`,
    "apt-get -qq update",
    `apt-get -qq install -y ${MANAGED_GUEST_BUILDER_PACKAGES.join(" ")} >/dev/null`,
    [
      "mmdebstrap --quiet --mode=root --variant=minbase --format=directory",
      ...APT_OPTIONS.map((option) => `--aptopt=${shellQuote(option)}`),
      ...DPKG_EXCLUDES.map((option) => `--dpkgopt=${shellQuote(option)}`),
      `--include=${MANAGED_GUEST_IMAGE_PACKAGES.join(",")}`,
      `${MANAGED_GUEST_UBUNTU_CODENAME} /rootfs`,
      ...MANAGED_GUEST_UBUNTU_SUITES.map((suite) =>
        shellQuote(snapshotSource(architecture, suite, "copy")),
      ),
    ].join(" "),
    `chroot /rootfs dpkg-query -W ${MANAGED_GUEST_IMAGE_PACKAGES.join(" ")} >/dev/null`,
    `for excluded in ${MANAGED_GUEST_EXCLUDED_PACKAGES.join(" ")}; do if chroot /rootfs dpkg-query -W -f='\${db:Status-Abbrev}' "$excluded" 2>/dev/null | grep -q '^ii'; then echo "excluded package $excluded is installed" >&2; exit 1; fi; done`,
    "chroot /rootfs dpkg-query -W -f='${Package} ${Version}\\n' > /out/packages.txt",
    "printf 'LANG=C.UTF-8\\n' > /rootfs/etc/default/locale",
    "rm -f /rootfs/etc/apt/sources.list /rootfs/etc/apt/sources.list.d/* /rootfs/etc/apt/apt.conf.d/99mmdebstrap",
    `printf 'Types: deb\\nURIs: ${architecture === "arm64" ? "http://ports.ubuntu.com/ubuntu-ports/" : "http://archive.ubuntu.com/ubuntu/"}\\nSuites: ${MANAGED_GUEST_UBUNTU_SUITES.join(" ")}\\nComponents: main restricted universe multiverse\\nSigned-By: ${MANAGED_GUEST_UBUNTU_KEYRING}\\n' > /rootfs/etc/apt/sources.list.d/ubuntu.sources`,
    ...vmBaseToolsImageCommands({
      inputsRoot: "/ubuntu-inputs",
      architecture: managedGuestDebianArchitecture(architecture),
      rootfs: "/rootfs",
    }),
    "printf 'outer\\n' > /rootfs/etc/hostname",
    "printf '127.0.0.1 localhost\\n::1 localhost ip6-localhost ip6-loopback\\n' > /rootfs/etc/hosts",
    "ln -sfn /proc/net/pnp /rootfs/etc/resolv.conf",
    "if [ -e /rootfs/etc/machine-id ]; then : > /rootfs/etc/machine-id; fi",
    "test -x /rootfs/usr/bin/bash",
    "test -s /rootfs/etc/ssl/certs/ca-certificates.crt",
    "test -x /rootfs/usr/lib/apt/apt-helper",
    "chroot /rootfs /usr/bin/bash -c 'command -v apt-get && command -v ip && command -v awk && command -v sha256sum && command -v openssl' >/dev/null",
    "mkdir -p /rootfs/usr/sbin /rootfs/var/lib/outer /rootfs/proc /rootfs/sys /rootfs/dev /rootfs/tmp",
    "chmod 0700 /rootfs/var/lib/outer",
    "chmod 1777 /rootfs/tmp",
    "rm -f /rootfs/sbin/init",
    "install -m 0755 /inputs/init /rootfs/sbin/init",
    "chroot /rootfs /bin/sh -n /sbin/init",
    "test ! -e /rootfs/var/lib/outer/exec-fence.json",
    "test ! -e /rootfs/usr/sbin/outer-exec-server",
    "cmp /inputs/init /rootfs/sbin/init",
    'test "$(stat -L -c %a /rootfs/sbin/init)" = 755',
    "find /rootfs/var/log -xdev -type f -exec truncate -s 0 {} +",
    'find /rootfs -xdev -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +',
    `E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" mkfs.ext4 -q -F -b 4096 -d /rootfs -L outer-fc -U ${managedGuestDiskId(architecture)} -E hash_seed=${managedGuestDiskId(architecture)} /out/rootfs.ext4 ${String(MANAGED_GUEST_IMAGE_BYTES / 4096)}`,
    MANAGED_GUEST_INODE_TIMES_SCRIPT,
    "e2fsck -fn /out/rootfs.ext4 >/dev/null 2>&1",
    'touch -d "@$SOURCE_DATE_EPOCH" /out/rootfs.ext4',
    "chmod 0644 /out/rootfs.ext4 /out/packages.txt",
    "",
  ].join("\n")

export const ManagedGuestImageManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION),
  platform: Schema.Literals(["linux/arm64", "linux/amd64"]),
  builderImage: Schema.Literal(MANAGED_GUEST_BUILDER_IMAGE),
  ubuntu: Schema.Struct({
    snapshot: Schema.Literal(MANAGED_GUEST_UBUNTU_SNAPSHOT),
    buildInputsSha256: digest,
  }),
  kernel: Schema.Struct({
    fileName: Schema.Literal("vmlinux"),
    sha256: digest,
    bytes: Schema.Int,
  }),
  rootfs: Schema.Struct({
    fileName: Schema.Literal("rootfs.ext4"),
    sha256: digest,
    bytes: Schema.Literal(MANAGED_GUEST_IMAGE_BYTES),
  }),
  initSha256: digest,
  attachedExecServer: Schema.Literal(MANAGED_GUEST_ATTACHED_EXEC_SERVER),
  initPath: Schema.Literal("/sbin/init"),
  kernelCommandLine: Schema.Literal(
    "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/sbin/init",
  ),
  requiredGenerationArgument: Schema.Literal(
    "outer.generation=<positive-safe-integer>",
  ),
  execServerPort: Schema.Literal(5002),
  maximumFrameBytes: Schema.Literal(1_048_576),
  reproducibleImageBytes: Schema.Literal(false),
}).check(
  Schema.makeFilter((image) => {
    const inputs = managedGuestInputs(
      image.platform === "linux/arm64" ? "arm64" : "x64",
    )
    return image.kernel.sha256 === inputs.kernel.sha256 &&
      image.kernel.bytes === inputs.kernel.bytes
      ? undefined
      : "Managed guest image inputs must match the image's architecture."
  }),
)

export const hashManagedGuestFile = (filePath: string, maximumBytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* io(fs.stat(filePath))
    if (
      info.type !== "File" ||
      info.size < 1n ||
      info.size > BigInt(maximumBytes)
    )
      return yield* Effect.fail(
        refused("invalid_input", "Input is not a bounded regular file."),
      )
    const hasher = yield* Effect.try({
      try: () => new CryptoHasher("sha256"),
      catch: () => refused("io", "Incremental hash initialization failed."),
    })
    let bytes = 0
    yield* fs.stream(filePath, { chunkSize: 1_048_576 }).pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          bytes += chunk.byteLength
          if (bytes > maximumBytes)
            return yield* Effect.fail(
              refused("input_changed", "File grew beyond its byte limit."),
            )
          return yield* Effect.try({
            try: () => hasher.update(chunk),
            catch: () => refused("io", "Incremental hash update failed."),
          })
        }),
      ),
      Effect.mapError(() =>
        refused("input_changed", "Bounded file hash failed."),
      ),
    )
    if (BigInt(bytes) !== info.size)
      return yield* Effect.fail(
        refused("input_changed", "File changed while hashing."),
      )
    const hex = yield* Effect.try({
      try: () => hasher.digest("hex"),
      catch: () => refused("io", "Incremental hash finalization failed."),
    })
    return { sha256: `sha256:${hex}`, bytes }
  })

const WRITTEN_RANGES_DIGEST_LABEL = "outer.firecracker-written-ranges-digest.v1"
const SEEK_DATA = 3
const SEEK_HOLE = 4

const linuxSeek = () => {
  const libc = dlopen("libc.so.6", {
    lseek: {
      args: [FFIType.i32, FFIType.i64, FFIType.i32],
      returns: FFIType.i64,
    },
  })
  return (descriptor: number, offset: number, whence: number) =>
    Number(libc.symbols.lseek(descriptor, offset, whence))
}

const uint64 = (value: number) => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true)
  return bytes
}

const writtenRangesDigest = async (filePath: string, maximumBytes: number) => {
  const seek = linuxSeek()
  const handle = await open(filePath, "r")
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size < 1 || before.size > maximumBytes)
      return null
    const size = before.size
    const hasher = new CryptoHasher("sha256")
    hasher.update(WRITTEN_RANGES_DIGEST_LABEL)
    hasher.update(uint64(size))
    const buffer = new Uint8Array(4_194_304)
    let offset = 0
    while (offset < size) {
      const dataStart = seek(handle.fd, offset, SEEK_DATA)
      if (dataStart < 0 || dataStart >= size) break
      const holeStart = seek(handle.fd, dataStart, SEEK_HOLE)
      const dataEnd =
        holeStart <= dataStart || holeStart > size ? size : holeStart
      hasher.update(uint64(dataStart))
      hasher.update(uint64(dataEnd - dataStart))
      let position = dataStart
      while (position < dataEnd) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.byteLength, dataEnd - position),
          position,
        )
        if (bytesRead <= 0) return null
        hasher.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      offset = dataEnd
    }
    const after = await handle.stat()
    if (after.size !== size || after.mtimeMs !== before.mtimeMs) return null
    return { sha256: `sha256:${hasher.digest("hex")}`, bytes: size }
  } finally {
    await handle.close()
  }
}

export const hashWrittenRanges = (filePath: string, maximumBytes: number) =>
  Effect.tryPromise({
    try: () => writtenRangesDigest(filePath, maximumBytes),
    catch: () => refused("io", "Written-range disk hash failed."),
  }).pipe(
    Effect.flatMap((digest) =>
      digest === null
        ? Effect.fail(
            refused(
              "input_changed",
              "Disk is not a bounded regular file or changed while hashing.",
            ),
          )
        : Effect.succeed(digest),
    ),
  )

export class ManagedGuestImageHasher extends Context.Service<
  ManagedGuestImageHasher,
  {
    readonly hash: (
      filePath: string,
      maximumBytes: number,
    ) => Effect.Effect<
      { readonly sha256: string; readonly bytes: number },
      ManagedGuestImageError
    >
  }
>()("@outer/firecracker/ManagedGuestImageHasher") {}

export const readManagedGuestInputText = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* io(fs.stat(filePath))
    if (info.type !== "File" || info.size < 1n || info.size > 65536n)
      return yield* Effect.fail(
        refused("invalid_input", "JSON input must be a bounded regular file."),
      )
    const text = yield* io(
      Stream.mkString(
        Stream.decodeText(fs.stream(filePath, { bytesToRead: 65537 })),
      ),
    )
    if (new TextEncoder().encode(text).byteLength > 65536)
      return yield* Effect.fail(
        refused("input_changed", "JSON input grew beyond its byte limit."),
      )
    return text
  })

export class ManagedGuestImageBuilder extends Context.Service<
  ManagedGuestImageBuilder,
  {
    readonly run: (
      executable: string,
      arguments_: ReadonlyArray<string>,
    ) => Effect.Effect<void, ManagedGuestImageError>
  }
>()("@outer/firecracker/ManagedGuestImageBuilder") {}

export const makeManagedGuestImageBuilder = Effect.gen(function* () {
  const provideChildProcesses = yield* captureProcessSpawner
  return {
    run: (executable: string, arguments_: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const environmentProjection = yield* makeHostProcessEnvironment({
            purpose: "artifact_builder",
            managedPlatform: {
              HOME: yield* Config.String("HOME").pipe(Config.withDefault("/")),
              PATH: yield* Config.String("PATH").pipe(
                Config.withDefault("/usr/bin:/bin"),
              ),
              LANG: "C",
            },
          })
          const child = yield* spawnProjectedCommand(
            makeProjectedCommand(executable, arguments_, {
              environmentProjection,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
          )
          const boundedText = (stream: typeof child.stdout) =>
            Stream.runFold(
              Stream.decodeText(stream),
              () => "",
              (output, chunk) => (output + chunk).slice(0, 32768),
            )
          const [stdout, stderr, code] = yield* Effect.all(
            [
              boundedText(child.stdout),
              boundedText(child.stderr),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          )
          const container = arguments_[2]
          const alreadyRemoved =
            arguments_[0] === "rm" &&
            arguments_[1] === "--force" &&
            container !== undefined &&
            stderr.includes(`No such container: ${container}`)
          if (code !== 0 && !alreadyRemoved)
            return yield* Effect.fail(
              new ManagedGuestImageError({
                code: "builder_failed",
                message: "Offline image builder exited unsuccessfully.",
                diagnostics: `${stdout}${stderr}`,
              }),
            )
          return undefined
        }),
      ).pipe(
        provideChildProcesses,
        Effect.mapError((error) =>
          error instanceof ManagedGuestImageError
            ? error
            : refused(
                "builder_failed",
                "Offline image builder process failed.",
              ),
        ),
        Effect.timeoutOrElse({
          duration: "25 minutes",
          orElse: () =>
            Effect.fail(
              refused(
                "deadline",
                "Offline image builder exceeded its deadline.",
              ),
            ),
        }),
      ),
  }
})

const managedGuestBuilderArguments = (
  container: string,
  stagingRoot: string,
  inputsRoot: string,
  outputRoot: string,
  architecture: ManagedGuestArchitecture = "arm64",
) => [
  "create",
  "--pull=never",
  "--name",
  container,
  "--platform",
  managedGuestInputs(architecture).platform,
  "--network=none",
  "--security-opt=no-new-privileges",
  "--pids-limit=512",
  "--memory=2g",
  "--cpus=2",
  "--mount",
  `type=bind,source=${stagingRoot},target=/inputs,readonly`,
  "--mount",
  `type=bind,source=${inputsRoot},target=/ubuntu-inputs,readonly`,
  "--mount",
  `type=bind,source=${outputRoot},target=/out`,
  MANAGED_GUEST_BUILDER_IMAGE,
  "/bin/sh",
  "/inputs/build.sh",
]

export const managedGuestContainerInputsDigest = (
  architecture: ManagedGuestArchitecture,
) =>
  `sha256:${new CryptoHasher("sha256")
    .update(
      JSON.stringify({
        schemaVersion: FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION,
        builder: managedGuestBuilderArguments(
          "container",
          "/staged-inputs",
          "/ubuntu-inputs",
          "/output",
          architecture,
        ),
        init: MANAGED_GUEST_INIT,
        build: managedGuestBuildScript(architecture),
        kernel: managedGuestInputs(architecture).kernel,
        imageBytes: MANAGED_GUEST_IMAGE_BYTES,
      }),
    )
    .digest("hex")}`

export const buildManagedGuestImage = (
  requestInput: ManagedGuestImageRequest,
  target: {
    readonly architecture: ManagedGuestArchitecture
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const crypto = yield* Crypto.Crypto
      const builder = yield* ManagedGuestImageBuilder
      const hasher = yield* ManagedGuestImageHasher
      const request = yield* Schema.decodeUnknownEffect(
        ManagedGuestImageRequestSchema,
        { onExcessProperty: "error" },
      )(requestInput).pipe(
        Effect.mapError(() =>
          refused(
            "invalid_input",
            "Image producer requires canonical absolute input and output paths.",
          ),
        ),
      )
      for (const value of Object.values(request)) {
        if (path.normalize(value) !== value)
          return yield* Effect.fail(
            refused("invalid_input", "Image paths must be normalized."),
          )
      }
      if (yield* io(fs.exists(request.outputRoot)))
        return yield* Effect.fail(
          refused("output_exists", "Image output directory already exists."),
        )
      for (const value of [
        request.inputsRoot,
        request.kernelPath,
        request.builderExecutable,
        path.dirname(request.outputRoot),
      ]) {
        if ((yield* io(fs.realPath(value))) !== value)
          return yield* Effect.fail(
            refused(
              "invalid_input",
              "Image inputs and output parent must not traverse symbolic links.",
            ),
          )
      }
      const { architecture } = target
      const inputs = managedGuestInputs(architecture)
      const buildInputs = yield* verifyManagedGuestBuildInputs({
        inputsRoot: request.inputsRoot,
        architecture,
      }).pipe(
        Effect.mapError((error) => refused("invalid_input", error.message)),
      )
      const staging = yield* io(
        fs.makeTempDirectoryScoped({
          directory: path.dirname(request.outputRoot),
          prefix: ".outer-fc-image-",
        }),
      )
      const output = path.join(staging, "output")
      const stagedInputs = path.join(staging, "inputs")
      yield* io(fs.makeDirectory(output))
      yield* io(fs.makeDirectory(stagedInputs))
      const copyPinned = (
        source: string,
        target: string,
        sha256: string,
        maximum: number,
        expectedBytes?: number,
      ) =>
        Effect.gen(function* () {
          if ((yield* io(fs.realPath(source))) !== source)
            return yield* Effect.fail(
              refused(
                "invalid_input",
                "Pinned source traverses a symbolic link.",
              ),
            )
          const before = yield* hasher.hash(source, maximum)
          if (
            before.sha256 !== sha256 ||
            (expectedBytes !== undefined && before.bytes !== expectedBytes)
          )
            return yield* Effect.fail(
              refused(
                "input_changed",
                "Pinned input digest or byte count does not match.",
              ),
            )
          yield* io(fs.copyFile(source, target))
          const copied = yield* hasher.hash(target, maximum)
          const after = yield* hasher.hash(source, maximum)
          if (
            copied.sha256 !== before.sha256 ||
            after.sha256 !== before.sha256 ||
            copied.bytes !== before.bytes ||
            after.bytes !== before.bytes
          )
            return yield* Effect.fail(
              refused("input_changed", "Pinned input changed during staging."),
            )
          yield* io(fs.chmod(target, 0o644))
          return copied
        })
      const kernel = yield* copyPinned(
        request.kernelPath,
        path.join(output, "vmlinux"),
        inputs.kernel.sha256,
        134_217_728,
        inputs.kernel.bytes,
      )
      yield* io(
        fs.writeFileString(path.join(stagedInputs, "init"), MANAGED_GUEST_INIT),
      )
      yield* io(
        fs.writeFileString(
          path.join(stagedInputs, "build.sh"),
          managedGuestBuildScript(architecture),
        ),
      )
      const initSha256 = `sha256:${Hex.encode(yield* io(crypto.digest("SHA-256", new TextEncoder().encode(MANAGED_GUEST_INIT))))}`
      const container = `outer-fc-image-${Hex.encode(yield* io(crypto.randomBytes(12)))}`
      yield* Effect.addFinalizer(() =>
        builder
          .run(request.builderExecutable, ["rm", "--force", container])
          .pipe(
            Effect.timeoutOrElse({
              duration: "20 seconds",
              orElse: () =>
                Effect.fail(
                  refused("deadline", "Builder cleanup exceeded its deadline."),
                ),
            }),
            Effect.interruptible,
            Effect.orDie,
          ),
      )
      yield* builder.run(
        request.builderExecutable,
        managedGuestBuilderArguments(
          container,
          stagedInputs,
          request.inputsRoot,
          output,
          architecture,
        ),
      )
      yield* builder.run(request.builderExecutable, [
        "start",
        "--attach",
        container,
      ])
      for (const name of ["rootfs.ext4", "vmlinux", "packages.txt"]) {
        const destination = path.join(output, name)
        if ((yield* io(fs.realPath(destination))) !== destination)
          return yield* Effect.fail(
            refused(
              "invalid_output",
              "Builder output traverses a symbolic link.",
            ),
          )
        const info = yield* io(fs.stat(destination))
        if (info.type !== "File" || (info.mode & 0o777) !== 0o644)
          return yield* Effect.fail(
            refused(
              "invalid_output",
              "Builder output has an unexpected type or mode.",
            ),
          )
      }
      const produced = yield* hasher.hash(
        path.join(output, "rootfs.ext4"),
        MANAGED_GUEST_IMAGE_BYTES,
      )
      if (produced.bytes !== MANAGED_GUEST_IMAGE_BYTES)
        return yield* Effect.fail(
          refused(
            "invalid_output",
            "Root filesystem image has an unexpected size.",
          ),
        )
      const image = yield* io(
        fs.open(path.join(output, "rootfs.ext4"), { flag: "r" }),
      )
      yield* io(image.seek(BigInt(1080), "start"))
      const magic = new Uint8Array(2)
      yield* io(image.read(magic))
      if (magic[0] !== 0x53 || magic[1] !== 0xef)
        return yield* Effect.fail(
          refused(
            "invalid_output",
            "Root filesystem output is not an ext4 image.",
          ),
        )
      const observedKernel = yield* hasher.hash(
        path.join(output, "vmlinux"),
        134_217_728,
      )
      if (
        observedKernel.sha256 !== kernel.sha256 ||
        observedKernel.bytes !== kernel.bytes
      )
        return yield* Effect.fail(
          refused("invalid_output", "Builder changed the pinned kernel."),
        )
      const result = yield* Schema.decodeUnknownEffect(
        ManagedGuestImageManifestSchema,
      )({
        schemaVersion: FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION,
        platform: inputs.platform,
        builderImage: MANAGED_GUEST_BUILDER_IMAGE,
        ubuntu: {
          snapshot: buildInputs.inputs.snapshot,
          buildInputsSha256: buildInputs.lockSha256,
        },
        kernel: { fileName: "vmlinux", ...kernel },
        rootfs: { fileName: "rootfs.ext4", ...produced },
        initSha256,
        attachedExecServer: MANAGED_GUEST_ATTACHED_EXEC_SERVER,
        initPath: "/sbin/init",
        kernelCommandLine:
          "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/sbin/init",
        requiredGenerationArgument: "outer.generation=<positive-safe-integer>",
        execServerPort: 5002,
        maximumFrameBytes: 1_048_576,
        reproducibleImageBytes: false,
      }).pipe(
        Effect.mapError(() =>
          refused("invalid_output", "Image output manifest is invalid."),
        ),
      )
      yield* io(
        fs.writeFileString(
          path.join(output, "manifest.json"),
          `${JSON.stringify(result, null, 2)}\n`,
        ),
      )
      if (yield* io(fs.exists(request.outputRoot)))
        return yield* Effect.fail(
          refused("output_exists", "Image output appeared during the build."),
        )
      yield* io(fs.rename(output, request.outputRoot))
      return result
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 minutes",
      orElse: () =>
        Effect.fail(
          refused(
            "deadline",
            "Managed image production exceeded its overall deadline.",
          ),
        ),
    }),
  )

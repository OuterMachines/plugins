import type { PlaceAttemptWorkspace } from "@outer/services/place"
import { placeError } from "@outer/services/place"
import type { FolderContentStore } from "@outer/services/folder-content"
import { materializeExecWorkspaces } from "@outer/exec-server"
import {
  runExecScript,
  type ExecScriptAttach,
  type ExecScriptRequest,
  type ExecScriptWireValue,
} from "@outermachines/visor/agent/script"
import { Effect, Schema } from "effect"
import { digestText } from "@outermachines/visor/apple/digest"
import type { AppleVirtualizationSharedDirectory } from "@outermachines/visor/apple/protocol"
import * as Crypto from "@outer/utils/crypto"

const protectedRoots = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/opt/outer",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
  "/workspace",
]
const sharePath = Schema.String.check(
  Schema.isPattern(
    /^\/(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)(?!.*\/$)[^\u0000]+$/u,
  ),
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) =>
    protectedRoots.some(
      (root) => value === root || value.startsWith(`${root}/`),
    )
      ? "Host Folder shares cannot replace the guest operating system."
      : undefined,
  ),
)

const refused = (message: string) =>
  placeError({ code: "launch_failed", message })
const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`

export type AppleFolderMount = NonNullable<
  PlaceAttemptWorkspace["folderExecutionDirectory"]
>["mounts"][number]

export const appleFolderMounts = (
  workspace: PlaceAttemptWorkspace | undefined,
): ReadonlyArray<AppleFolderMount> =>
  workspace?.folderExecutionDirectory?.mounts ?? []

const readViewsOf = (mount: AppleFolderMount) =>
  mount.placement !== "on_disk"
    ? []
    : [
        ...(mount.access === "read_only" ? [mount.readView] : []),
        ...(mount.sharedReadPaths ?? []),
      ].filter(
        (readView) =>
          readView !== mount.taskFolder &&
          !readView.startsWith(`${mount.taskFolder}/`),
      )

export const shareCovers = (
  admitted: AppleVirtualizationSharedDirectory,
  required: AppleVirtualizationSharedDirectory,
) =>
  (!admitted.readOnly || required.readOnly) &&
  ((admitted.name === required.name &&
    admitted.hostPath === required.hostPath) ||
    required.hostPath.startsWith(`${admitted.hostPath}/`))

export const appleFolderShares = (
  mounts: ReadonlyArray<AppleFolderMount>,
  instanceFolder?: string,
) =>
  Effect.gen(function* () {
    const directories = new Map<string, boolean>()
    if (instanceFolder !== undefined) {
      yield* Schema.decodeUnknownEffect(sharePath)(instanceFolder).pipe(
        Effect.mapError(() =>
          refused(
            `The instance's folder cannot be mirrored safely in the guest: ${instanceFolder}`,
          ),
        ),
      )
      directories.set(instanceFolder, false)
    }
    const inInstance = (hostPath: string) =>
      instanceFolder !== undefined &&
      (hostPath === instanceFolder || hostPath.startsWith(`${instanceFolder}/`))
    for (const mount of mounts) {
      if (mount.placement !== "on_disk") continue
      for (const [hostPath, readOnly] of [
        ...readViewsOf(mount).map((path) => [path, true] as const),
        [mount.taskFolder, false],
        ...mount.sharedWritePaths.map((path) => [path, false] as const),
      ] as const) {
        if (inInstance(hostPath)) continue
        yield* Schema.decodeUnknownEffect(sharePath)(hostPath).pipe(
          Effect.mapError(() =>
            refused(
              `Host Folder share cannot be mirrored safely in the guest: ${hostPath}`,
            ),
          ),
        )
        const previous = directories.get(hostPath)
        directories.set(
          hostPath,
          previous === undefined ? readOnly : previous && readOnly,
        )
      }
    }
    const entries = [...directories]
    const effective = entries.filter(
      ([hostPath, readOnly]) =>
        !entries.some(
          ([parentPath, parentReadOnly]) =>
            parentPath !== hostPath &&
            (!parentReadOnly || readOnly) &&
            hostPath.startsWith(`${parentPath}/`),
        ),
    )
    return yield* Effect.forEach(
      effective.sort(([left], [right]) => left.localeCompare(right)),
      ([hostPath, readOnly]) =>
        digestText(hostPath).pipe(
          Effect.map(
            (name): AppleVirtualizationSharedDirectory => ({
              name: name.slice(7),
              hostPath,
              readOnly,
            }),
          ),
        ),
    )
  })

const runShareScript = <E, R>(input: {
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly exchange: (
    request: ExecScriptRequest,
  ) => Effect.Effect<ExecScriptWireValue, E, R>
  readonly attach: ExecScriptAttach
  readonly script: string
}) =>
  Effect.gen(function* () {
    let diagnostic = ""
    const outcome = yield* runExecScript({
      fence: input.fence,
      processId: `folder-shares:${yield* Crypto.Crypto.use((crypto) => crypto.randomUUIDv4)}`,
      script: input.script,
      timeoutMs: 30_000,
      exchange: input.exchange,
      attach: input.attach,
      onOutput: (_stream, bytes) =>
        Effect.sync(() => {
          diagnostic = `${diagnostic}${new TextDecoder().decode(bytes)}`.slice(
            -4096,
          )
        }),
    })
    return { outcome, diagnostic }
  }).pipe(
    Effect.flatMap(({ outcome, diagnostic }) =>
      outcome.exitCode !== 0 || outcome.timedOut
        ? Effect.fail(
            refused(`Guest Folder shares could not be mounted: ${diagnostic}`),
          )
        : Effect.void,
    ),
  )

export type AppleShareDevices = ReadonlyArray<
  ReadonlyArray<AppleVirtualizationSharedDirectory>
>

const shareDevice = (index: number) =>
  index === 0
    ? { tag: "outer-folders", mountPoint: "/workspace/outer-host-shares" }
    : {
        tag: `outer-folders-${index}`,
        mountPoint: `/workspace/outer-host-shares-${index}`,
      }

const SHARE_HANDLES_BEFORE_TRIM = 20_000

const SHARE_HANDLE_TRIM = `setsid nohup flock -n /run/outer-share-handle-trim.lock sh -c 'while sleep 1; do [ "$(awk "\\$1==\\"fuse_inode\\"{print \\$2}" /proc/slabinfo)" -gt ${String(SHARE_HANDLES_BEFORE_TRIM)} ] && echo 2 > /proc/sys/vm/drop_caches; done' >/dev/null 2>&1 </dev/null &`

const uncoveredShareDevices = (
  shareDevices: AppleShareDevices,
): AppleShareDevices => {
  const all = shareDevices.flatMap((directories, device) =>
    directories.map((directory) => ({ device, directory })),
  )
  return shareDevices.map((directories, device) =>
    directories.filter(
      (directory) =>
        !all.some(
          (other) =>
            (other.device !== device || other.directory !== directory) &&
            ((other.directory.hostPath === directory.hostPath &&
              ((!other.directory.readOnly && directory.readOnly) ||
                (other.directory.readOnly === directory.readOnly &&
                  other.device > device))) ||
              ((!other.directory.readOnly || directory.readOnly) &&
                directory.hostPath.startsWith(`${other.directory.hostPath}/`))),
        ),
    ),
  )
}

const MACOS_SHARE_MOUNT_PREFIX = "/workspace/outer-host-shares"

const MACOS_DEAD_SHARE_LINKS = `drop_dead_share_links() {
  at=$1
  while [ "$at" != / ] && [ -n "$at" ]; do
    if [ -L "$at" ] && [ ! -e "$at" ]; then
      case "$(readlink -- "$at")" in ${MACOS_SHARE_MOUNT_PREFIX}*) rm -f -- "$at" ;; esac
    fi
    at=$(dirname -- "$at")
  done
}
drop_covered_share_links() {
  root=$1
  [ -d "$root" ] && [ ! -L "$root" ] || return 0
  find -P "$root" -type l 2>/dev/null | while IFS= read -r link; do
    case "$(readlink -- "$link")" in ${MACOS_SHARE_MOUNT_PREFIX}*) rm -f -- "$link" ;; esac
  done
  find -P "$root" -depth -type d 2>/dev/null | while IFS= read -r dir; do
    [ ! -L "$dir" ] && rmdir -- "$dir" 2>/dev/null || true
  done
}`

const macosShareScript = (shareDevices: AppleShareDevices) =>
  [
    "set -eu",
    MACOS_DEAD_SHARE_LINKS,
    ...shareDevices.flatMap((directories, index) => {
      if (directories.length === 0) return []
      const { tag, mountPoint } = shareDevice(index)
      return [
        `mkdir -p ${mountPoint}`,
        `if [ "$(stat -f %d ${mountPoint})" = "$(stat -f %d ${mountPoint}/..)" ]; then /sbin/mount_virtiofs ${tag} ${mountPoint}; fi`,
        ...directories.map((directory) => {
          const source = quote(`${mountPoint}/${directory.name}`)
          const destination = quote(directory.hostPath)
          return `drop_dead_share_links ${destination}
drop_covered_share_links ${destination}
mkdir -p -- "$(dirname -- ${destination})"
if [ -d ${destination} ] && [ ! -L ${destination} ]; then rmdir -- ${destination}; fi
ln -sfn -- ${source} ${destination}`
        }),
      ]
    }),
    "/bin/sync",
  ].join("\n")

const linuxShareScript = (shareDevices: AppleShareDevices) => {
  const mounts = shareDevices.flatMap((directories, index) => {
    if (directories.length === 0) return []
    const { tag, mountPoint } = shareDevice(index)
    return [
      `mkdir -p ${mountPoint}`,
      `if ! mountpoint -q ${mountPoint}; then mount -t virtiofs ${tag} ${mountPoint}; fi`,
    ]
  })
  const binds = shareDevices
    .flatMap((directories, index) => {
      const { mountPoint } = shareDevice(index)
      return directories.map((directory) => ({ mountPoint, directory }))
    })
    .toSorted(
      (left, right) =>
        left.directory.hostPath.length - right.directory.hostPath.length,
    )
    .map(({ mountPoint, directory }) => {
      const source = quote(`${mountPoint}/${directory.name}`)
      const destination = quote(directory.hostPath)
      return `test ! -L ${destination}
mkdir -p -- ${destination}
if [ "$(stat -c '%d:%i' -- ${source})" != "$(stat -c '%d:%i' -- ${destination})" ]; then mount --bind ${source} ${destination}; fi
[ "$(stat -c '%d:%i' -- ${source})" = "$(stat -c '%d:%i' -- ${destination})" ]`
    })
  return ["set -eu", ...mounts, ...binds, SHARE_HANDLE_TRIM].join("\n")
}

export const mountAppleShares = <E, R>(input: {
  readonly guestPlatform: "linux" | "macos"
  readonly shareDevices: AppleShareDevices
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly exchange: (
    request: ExecScriptRequest,
  ) => Effect.Effect<ExecScriptWireValue, E, R>
  readonly attach: ExecScriptAttach
}) => {
  const linked = uncoveredShareDevices(input.shareDevices)
  return linked.every((directories) => directories.length === 0)
    ? Effect.void
    : runShareScript({
        fence: input.fence,
        exchange: input.exchange,
        attach: input.attach,
        script:
          input.guestPlatform === "macos"
            ? macosShareScript(linked)
            : linuxShareScript(linked),
      })
}

export const unmountAppleShareDevice = <E, R>(input: {
  readonly guestPlatform: "linux" | "macos"
  readonly device: number
  readonly directories: ReadonlyArray<AppleVirtualizationSharedDirectory>
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly exchange: (
    request: ExecScriptRequest,
  ) => Effect.Effect<ExecScriptWireValue, E, R>
  readonly attach: ExecScriptAttach
}) => {
  const { mountPoint } = shareDevice(input.device)
  return runShareScript({
    fence: input.fence,
    exchange: input.exchange,
    attach: input.attach,
    script:
      input.guestPlatform === "macos"
        ? [
            "set -u",
            ...input.directories.map((directory) => {
              const destination = quote(directory.hostPath)
              return `if [ -L ${destination} ]; then
  case "$(readlink -- ${destination})" in ${mountPoint}/*) rm -f -- ${destination} ;; esac
fi
emptied=$(dirname -- ${destination})
while [ "$emptied" != / ] && [ -d "$emptied" ] && [ ! -L "$emptied" ] && [ "$(cd -- "$emptied" 2>/dev/null && pwd -P)" = "$emptied" ] && rmdir -- "$emptied" 2>/dev/null; do emptied=$(dirname -- "$emptied"); done`
            }),
            "/bin/sync",
            `if [ "$(stat -f %d ${mountPoint})" != "$(stat -f %d ${mountPoint}/..)" ]; then /sbin/umount ${mountPoint} || /sbin/umount -f ${mountPoint}; fi`,
          ].join("\n")
        : [
            "set -u",
            ...input.directories.map((directory) => {
              const source = quote(`${mountPoint}/${directory.name}`)
              const destination = quote(directory.hostPath)
              return `if mountpoint -q -- ${destination} && [ "$(stat -c '%d:%i' -- ${source} 2>/dev/null || true)" = "$(stat -c '%d:%i' -- ${destination} 2>/dev/null || true)" ]; then umount -- ${destination} || umount -l -- ${destination}; fi`
            }),
            `if mountpoint -q ${mountPoint}; then umount ${mountPoint} || umount -l ${mountPoint}; fi`,
          ].join("\n"),
  })
}

export const materializeAppleWorkspaces = <E, R>(input: {
  readonly guestPlatform: "linux" | "macos"
  readonly workspace: PlaceAttemptWorkspace
  readonly instanceFolder?: string
  readonly taskId: string
  readonly session?: string
  readonly transfer: Parameters<typeof materializeExecWorkspaces>[0]["transfer"]
  readonly content: Pick<FolderContentStore, "readChunk">
  readonly shareDevices: AppleShareDevices
  readonly fence: { readonly leaseId: string; readonly epoch: number }
  readonly exchange: (
    request: ExecScriptRequest,
  ) => Effect.Effect<ExecScriptWireValue, E, R>
  readonly attach: ExecScriptAttach
}) =>
  Effect.gen(function* () {
    const required = yield* appleFolderShares(
      appleFolderMounts(input.workspace),
      input.instanceFolder,
    )
    if (
      required.some(
        (directory) =>
          !input.shareDevices
            .flat()
            .some((admitted) => shareCovers(admitted, directory)),
      )
    )
      return yield* Effect.fail(
        refused(
          "Folder bindings changed after VM boot; a new place is required.",
        ),
      )
    yield* mountAppleShares(input)
    return yield* materializeExecWorkspaces({
      ...input,
      hostPathsShared: true,
      copiesEagerly: input.guestPlatform === "macos",
    })
  })

# Apple Virtualization place provider

Prepared capability plugin plus signed Swift host-control helper that runs
Outer Task places as Apple Virtualization framework guests on eligible
Apple-silicon Macs (any Apple-silicon chip, macOS 14 or newer, plus a live
framework/helper capability probe). Registration into platform-default
selection is a separate packet (`AIE-413`); this package builds the provider.

## Layout

- `src/helper-protocol.ts` — the length-prefixed JSON broker protocol shared
  with the Swift helper (startup configuration, requests, responses, exec
  exchange frames).
- `src/broker-client.ts` — spawns the signed helper, performs the startup
  handshake, and submits bounded lifecycle requests. The helper retains every
  Virtualization framework handle; the plugin only sees validated observations.
- `src/place-lifecycle.ts` — provider-level place operations
  (preflight, allocate, bind workspace, launch Attempt, exec server handshake, exec,
  quiesce, observe, sample, release, recover).
- `src/host-probe.ts` — host facts (`sysctl`, `df`), the Apple-silicon plus
  macOS 14 floor, and capacity-bounded offers (no fixed VM count is promised).
- `src/template.ts` — sealed local guest templates (`template.json` manifest
  with per-artifact digests and a seal fingerprint).
- `src/capability-report.ts` — computer probe (host floor, helper attestation,
  sealed templates, live helper preflight per profile, live capacity) and the
  `PlaceCapabilityReport` advertising the Linux/arm64 profile.
- `src/provider.ts` — the `PlaceProvider` binding, which
  reports the computer's `capabilities`, plus the plugin runtime layer
  (`createAppleVirtualizationPlaceLayer`). Work runs only in
  Task-owned VMs the trusted host driver prepares.
- `src/task-place.ts` — Task-owned VMs prepared before an Attempt, in
  which the Task's places run; no worker, harness or processor state lives in
  them.
- `packages/visor/apple` — visor's Swift package: `VisorAppleCore`
  (protocol, lease checks, framework executor, exec server channel) and the
  `visor-apple-helper` executable. The TypeScript side of the helper's
  protocol, leases, parked machines, snapshots and templates is in
  `packages/visor/src/apple`; this plugin keeps Outer's checks of work id,
  generation and fence and holds one lease per Task place.
- `scripts/fetch-linux-build-inputs.ts` — populates and locks the Ubuntu
  24.04 build input directory (snapshot indexes and the resolved `.deb`
  closure of the plain template).
- `scripts/build-linux-guest-template.ts` — builds and seals a Linux/arm64
  template offline from that directory (Ubuntu's `linux-image-virtual`
  kernel as a raw ARM64 `Image`, no initramfs, ext4 root booted with
  `init=/sbin/visor-init visor.net=dhcp`; visor-init starts the exec server
  from the read-only Outer disk the Gateway attaches).
- `packages/exec-server/native` — the common exec server
  (fence-gated `admit`/`wake`/`launch_attempt`/`quiesce`/`sample`/`release`
  commands and the bounded `visor.exec.v1` command runner) served over
  a Virtio socket.

## Building the helper

```sh
bun run --cwd packages/visor build:apple
codesign --force --options runtime \
  --sign "Developer ID Application: <name> (<team>)" \
  --entitlements packages/visor/apple/visor-apple-helper.entitlements \
  packages/visor/.build/apple/release/visor-apple-helper
codesign --verify --strict packages/visor/.build/apple/release/visor-apple-helper
```

`bun run --cwd packages/visor sign:apple` signs both visor binaries ad hoc
instead.

The Gateway pins the helper through `AppleVirtualizationHelperAttestationPolicy`
by its artifact digest. The policy is part of the release document
(`release.json`) that `scripts/build-runtime-pack-archive.ts` writes from a live
`codesign` observation of the signed helper, so the helper and its pin travel
together. Before any lifecycle request, `src/helper-observation.ts` checks with
`codesign` that the signature verifies strictly, that the helper carries the
`com.apple.security.virtualization` entitlement, and that its bytes still match
the pinned digest. No signing team is required (owner ruling 2026-09-27): a
Developer ID signature and an ad-hoc signature (`codesign --sign -`) are both
accepted when the digest and the entitlement match.

## Operator step: Linux/arm64 template

The Linux guest is a plain Ubuntu 24.04 (noble, arm64, glibc): the operating
system, apt, CA certificates, the kernel, and what the exec server needs
(`kmod`, `iproute2`), about 100 packages and 200 MiB on disk.
Machines start plain; plugins set them up. Everything a Task needs beyond that,
from git and language toolchains to the harnesses, comes from plugins' VM setup
sections, which the Space's setup snapshot runs once and saves (see below). The
everyday tools (git, Python, Node.js, Bun, ripgrep, build tools, ffmpeg, jq, curl and
unzip) are baked into the template at the pinned snapshot, and the plugin's
`base-tools` setup section only checks them and declares them. Building
the template takes two steps, run from the repository root: fetch and lock the
inputs (network), then build and seal the template (no network).

```sh
bun --conditions=development capabilities/plugins/place-apple-virtualization/scripts/fetch-linux-build-inputs.ts \
  --inputs-root /path/to/ubuntu-build-inputs
bun --conditions=development capabilities/plugins/place-apple-virtualization/scripts/build-linux-guest-template.ts \
  --inputs-root /path/to/ubuntu-build-inputs \
  --template-root "$HOME/Library/Application Support/Outer/virtualization/release/linux"
```

The image holds no Outer code: its init is visor's `visor-init`. Its
`template.json` says `attachedExecServer: "outer.attached-exec-server.v1"`:
every Linux VM the Gateway starts gets a second, read-only disk labelled
`visor-agent` (mounted at `/usr/lib/visor/agent-disk`) holding this Gateway's
exec server as `<key>/agent/visor-agent` and its guest runtime under
`<key>/runtime/`, the layout visor's own agent disk has, and visor-init starts
that exec server with `--attached-root <key folder>`, where it finds the
runtime without an upload. A VM started without the disk prints why on its
console and powers off. So neither a new Gateway nor a changed exec server or
runtime needs a new image, and `scripts/build-linux-guest-template.ts` and
`scripts/build-runtime-pack-archive.ts` take no Gateway release.

The Gateway makes the disk once per build (`src/attached-disk.ts`), when it
first inspects a computer's Linux VM place, as
`<privateStateRoot>/attached-disks/<key>.img` (mode 0444) with a `.json` record
of its digest; the key digests the runtime and exec server. A disk found again
is checked against that digest before use and made again if it is missing or
does not match; the Gateway log says how long making it took. Only the first VM
after a Gateway build change can wait for it. The helper attaches it read-only
(`attachedDisk` in the Linux guest profile, digest-checked like the base disk),
and a VM whose exec server is not the one on the disk is not used. A Space's
setup snapshot and a memory save therefore hold no Outer runtime; a memory save
is keyed on the Gateway's runtime and exec server, so it is restored only with
the disk of the same build attached.

A macOS VM (pack 0.28.0, `place-apple-macos`) takes the same shape. macOS
cannot read the Linux disk's ext2 file system, so its disk is HFS+, made with
`hdiutil makehybrid -hfs` from copies of the two files that are checked against
their digests first, with its own record schema, and it holds `exec-server/` and
`runtime/` at its root. The guest's launcher mounts it read-only at
`/usr/local/lib/outer/attached` and starts the exec server there with
`--attached-root`. The macOS image therefore holds no Outer exec server or
runtime either, its exec server is never replaced on contact, and its runtime is
never uploaded as it starts.

`fetch-linux-build-inputs.ts --plan` resolves the package closure without
downloading packages, and prints the package count and installed size.

**Inputs.** The fetch script reads the Ubuntu archive as it was at the fixed
snapshot `APPLE_LINUX_UBUNTU_SNAPSHOT` (`snapshot.ubuntu.com`, suites
`noble`, `noble-updates`, `noble-security`, components `main` and
`universe`). It stores each suite's `InRelease` and `Packages.gz` (verified
against the `InRelease` SHA-256 list) under `ubuntu/dists/`, resolves the
dependency closure of the Essential and `Priority: required` set, `apt`, the
template packages (`APPLE_LINUX_TEMPLATE_PACKAGES`) and the builder tools
(`mmdebstrap`, `e2fsprogs`, `xz-utils`), and downloads every `.deb` into
`ubuntu/pool/` verified against the index SHA-256 and size. It refuses a
closure that cannot be satisfied or that pulls in an excluded package such as
`systemd-sysv`. It then writes `build-inputs.json`
(`outer.apple-linux-build-inputs.v3`): every index and `.deb` with its SHA-256
and byte count. No upstream archive is part of the template. A later fetch reads
each `InRelease` from a complete lock for the same snapshot when its digest
matches, so a folder holding every input needs no network; a changed package list
downloads only what is new. Relock by hand with
`bun --conditions=development capabilities/plugins/place-apple-virtualization/scripts/lock-linux-build-inputs.ts /path/to/ubuntu-build-inputs`.

**Build.** The build script first verifies the locked directory: the file set
must equal the lock, every digest and size must match, every snapshot index
must be present, and every template and builder package must have a `.deb`.
It then runs the builder image pinned by digest (`APPLE_LINUX_BUILD_IMAGE`,
`ubuntu:24.04`) with Docker (arm64) and `--network none`. Inside, apt reads the
inputs as a local repository and checks each `InRelease` signature with the
builder's Ubuntu archive keyring, then the `Packages.gz` hashes and each `.deb`
hash, so the chain from the pinned image to every package stays verified
offline. `mmdebstrap` (`--variant=minbase`, no recommends, man pages, info
pages, docs and translations excluded) installs the root plus the template
packages. The build refuses when an excluded package is installed, installs
`/sbin/visor-init`, proves `bash`, `apt-get`, `apt-helper`, `ip`,
`modprobe`, `openssl` and the CA bundle are present, and checks that
the installed kernel ships `modules.dep` plus the
`vmw_vsock_virtio_transport`, `overlay` and `virtiofs` modules. Ubuntu's
generic arm64 kernel builds virtio-blk, virtio-pci, virtio-console, ext4 and
devtmpfs in, so the template boots `root=/dev/vda` without an initramfs;
init loads the vsock transport and overlay modules and mounts
`/dev/pts` and `/dev/shm`. The guest target is `linux/arm64/native` (glibc), so
the attached disk holds the exec server of the glibc build (`bun-linux-arm64`).

The result is a sealed template directory: `template.json`,
`vmlinuz` (the raw ARM64 `Image` unwrapped from Ubuntu's gzip-compressed
`vmlinuz`; an EFI zboot wrapper is unwrapped as well, since
`VZLinuxBootLoader` boots only the uncompressed image) and `base.img` (8 GiB
sparse ext4 root, cloned per Task place as its private disk and lengthened
to that place's disk size, 64 GiB unless the Space chose another; the plain
install measures about 200 MiB). The template id is
`outer.apple-virtualization.linux-aarch64.ubuntu-24.04.<sealed at>`. The
manifest declares `guestRuntimePacks` (`outer-virtualization-guest-runtime-packs.v3`):
the guest target (linux/arm64/native), delivery `vm_setup_install.v1`
(harnesses are installed by plugin VM setup sections, never streamed) and 2 GiB
of memory for harness places. The image declares no tools of its own. A
witness-only runtime pack such as `outer.git` is satisfied inside the VM by a
tool that an active plugin's setup section declares (Developer tools declares
`git`, `python3`, `node`, `rg`, `make`, `gcc`, `jq`, `curl` and `unzip`), and is
refused, naming that plugin, while no active plugin installs it. Templates
sealed with the v2 declaration (the dev box with `systemTools`) fail to load with
`template_manifest_invalid`, and the Linux profile reports `refused` until the
operator installs a release with the plain template. Linux guests
write their console to `<privateStateRoot>/places/<id>/console.log` for
host-side diagnosis; the exec server reports per-connection refusals there as
`exec-server:connection:<code>`.

## Setup snapshot disk cache

Templates sealed with `execPackCache: "outer.exec-pack-cache.v1"` let the
trusted host reuse a derived "base + setup" disk. The cache lives under
`<privateStateRoot>/pack-cache/<key>/` (`disk.img` plus `entry.json`), where
the key digests the plugin, the template's base fingerprint, the writable disk
size, and the VM setup snapshot key described below. The base fingerprint covers
what the base disk is made from (the pinned Ubuntu inputs, the kernel, the
packages and the guest scripts) and leaves out the Gateway's runtime and exec
server, which come from the attached disk, so a new Gateway keeps the snapshot
as it is. A Task place,
launch or prebuild that runs setup sections from a fresh template generation
builds an entry: after setup the host asks the broker to clone the disk
(`export_pack_cache`), which answers once the clone is synced and hashes it in
the background; `seal_pack_cache` returns the digest once that hash is done.
The host writes the entry with the broker's digest, renames the staging slot
into place and remembers the digest for the published path, and the broker
remembers it under the published path too, so neither side hashes the disk
again before it is first used. On a hit the generation is allocated from the
cached disk. A setup disk stays until the bound below gives it up, or until a launch
from a template with another base fingerprint, which removes it because it can never
be used again. A memory save also expires after 24 hours.
Setup disks and memory saves keep places of their own per owner: at most two
setup disks, and beside them at most two memory saves within 16 GiB of
allocated bytes. A new entry gives up the least recently used one of its own
kind, so a memory save never evicts the setup disk a boot starts from. A disk
whose bytes no longer match its entry is discarded and rebuilt. If the broker
refuses to allocate from a cached disk, the host discards that entry and the
same launch allocates from the template instead. A guest's exec server keeps its fence in
memory only, so a cached disk never carries a lease into another place; its
launcher still passes the generation and machine scope (`outer.machine`), which
the exec server ignores. A snapshot exported by a VM that will save its memory
carries that save key's fence, so the entry records the fence epoch and a VM
that starts from it fences above that epoch. VM guests never receive streamed Runtime Packs: the exec server
accepts no pack frames, and harnesses reach the VM only through plugin setup
sections or as tools the sealed image declares.

## Memory saves

A launch in network mode `none` saves the VM's memory once and later launches
restore it instead of booting. The key is the Task's owner (the same
`ownerPrincipalRef` its setup snapshot is kept for), the place digest
(the template seal, helper digest, the Gateway's exec server digest and the setup and boot
sections' digests), the Gateway's guest runtime digest and the VM's CPU
count, memory and disk size, so a save is restored only for the owner it was
made for, and a Gateway build with another runtime makes a new save. A VM's
runtime is on its attached disk, so a restored VM starts it without an upload.
The save is taken after setup and boot sections ran and before anything of the Task enters: the broker starts such a VM with an empty `outer-folders` share and
a kernel command line named by the save key (`machineSaveScope`), the exec server
fence uses a lease named by the save key, and the Task's Folder shares are
attached (`attach_shares`) only after the save point. `save_machine` closes
the exec server channel and waits 300 ms so the exec server closes its end before the
pause (a VM paused with that connection still open loses the first fence
after a restore), then pauses the VM, writes `machine.vzsave`, clones the
disk, resumes and syncs the staged files, and answers. The broker hashes the staged disk and state in the background, and a
background fiber of the Task place asks `seal_pack_cache` for the
digests and publishes the save once they arrive. Until then the save is only a
staging slot, so a launch in that window boots; closing the Task place
waits for a started save before the helper is released. A restore
allocates from the saved disk with the saved machine identifier, restores and
resumes, then installs a new fence (same lease, a higher epoch, a new token),
admits with the host's time and runs `perl` in the guest to add 64 bytes of
host entropy and force a CRNG reseed, so two VMs restored from one save never
share random state. Any failure while restoring discards the save, boots the
VM once and is recorded on the Attempt as `placeStart.restoreFailure`
and in the Gateway log. When Apple Virtualization refused the restore or the
resume after it, the failure carries Apple's description, failure reason and
recovery suggestion and the domain and code of the error and of up to four
errors under it, at most 512 characters, with every path outside the
helper's private state folder replaced by `<host path>` and that folder
shown as `<VM folder>`; a failed memory save is reported the same way.

A locked Mac is the exception. macOS opens a saved VM's memory only while the
person's keybag is unlocked: the save is encrypted to a Secure Enclave key, and
while the screen is locked Virtualization's decryption fails
(`errSecInteractionNotAllowed`, AKS `kIOReturnNotPermitted`) and the restore
fails with `VZErrorDomain` 12, “permission denied”. Saving needs only the public
half of that key, so a save made while locked restores once the Mac is
unlocked. The broker counts a refused restore as the lock's when the error
chain carries one of those two codes, or when it is `VZErrorDomain` 12 and the
console session of the broker's own user reads locked or absent (IOKit's
`IOConsoleUsers`, `CGSSessionScreenIsLocked`). It then refuses with
`machine_restore_failed` and `retryable` true. The Task place keeps the
save, boots the VM, makes no new save for it, logs the broker's message, and
`placeStart.restoreFailure` reads “This Mac is locked, so macOS can't
open the VM's saved memory; the VM started fresh instead, and its saved
memory is kept for when the Mac is unlocked.” The next Task on an unlocked
Mac restores the kept save. A spare VM is not restored while the Mac is
locked. This holds for Linux and macOS VMs alike.

A restored VM keeps the saved generic machine identifier, because
`restoreMachineStateFrom` accepts only the configuration the state was saved
with; a cold boot makes a new one. Saves live in the setup snapshot store under
the same limits, and a save counts its memory and its disk's allocated bytes
against the 16 GiB before it is taken. A save needs its memory plus 20 GB free;
when removing every unused entry could not reach that, nothing is removed and
the VM is not saved. NAT VMs always boot, since their network identity is per
launch.

## Folder shares

Every VM boots with nine Virtio file-system devices: `outer-folders`,
which carries the Folder shares the VM boots with, and eight spares,
`outer-folders-1` to `outer-folders-8`, which share nothing. The guest
mounts a device at `/workspace/outer-host-shares` (a spare at
`/workspace/outer-host-shares-<n>`) and binds each share at its host path.
When a Task joins a running VM and reads directories the VM does not share
yet, such as a newer version of the Space folder, the host sends
`attach_shares` with `shareDevice` and those directories. The broker sets
them on that spare only when it shares nothing yet and no other device
shares one of its paths, and the guest mounts it. The boot device and every
mount in use are never changed, so a process already working in a share
keeps its working folder. A restored VM has the same devices, every spare
still empty. A directory inside one a device already shares with the same
access is reached through that share and adds none, so no directory is
reached through two shares at once. When the last Task that needs a spare's
directories leaves, the guest unmounts it while it is still attached, so a
forced unmount works even though Spotlight's indexer (`mds`) in a macOS guest
holds each share mount's root open, and then the host sends `release_shares`
with `shareDevice`: the broker empties that spare (never the boot device), so
the spare serves the next joiner. A spare the guest cannot unmount stays
attached and is tried again when the next Task leaves. Linking a directory first
removes any link on its path that points into a share mount that is gone, as
one left from before a restart does, and each share script ends with `sync`,
so a link it removed stays removed if the VM stops soon after. A Task created with another Task whose
shares would need a ninth spare, or would cover or reshare with other access
a directory the VM shares for another Task, gets a VM of its own. A Task
joining a Space's macOS VM instead asks the Tasks in its way to leave and
waits for them, as the macOS plugin's README says.

Both VMs declare `folderViews: "copy"`, so a Task's Folders on disk are
never shared live. Each Folder the Task may edit is its own copy in the
Task folder's edit area, made at the Task's checkout for the Attempt that may
edit it and reached through the instance folder's share, so it adds no share;
the guest's Folder links are refreshed before each turn reaches the guest. A Folder it may
only read is its recorded version, the tracked files the provider writes
under its custody, shared read-only.

## VM setup and the setup snapshot

When a launch carries a VM setup plan (the gateway assembles it from enabled
plugins' setup sections, in plugin id then section id order, followed by the
Space's own section), the trusted host verifies the plan's digests and runs it
before any workspace, exec, or process frame. Each section runs as root in its
own `bash` process under `set -euo pipefail`, started and stopped with
`visor.process.v1` script frames (`script_spawn`, `script_stop`,
`script_quiesce`); its output is read over the same resumable stream as any
command's, by an attach through the VM's relay. Sections that list runtime packs receive the
host-resolved identity of each one as `OUTER_ARTIFACT_<PACK>_VERSION`, `_URL`,
`_SHA256` (hex), `_ENTRYPOINT`, `_INTEGRITY` and `_BYTES`, plus the whole list
as JSON in `OUTER_VM_SETUP_ARTIFACTS_JSON`. Setup reaches the network through
the cell egress broker in open mode whatever the Space's Task posture; the
listener is closed again before the Task's own egress opens. Outside a direct
Space, setup has no direct uplink on Apple: the NAT attachment and the vmnet
framework offer no destination filter on the host and the Mac's packet filter
needs root, so setup's bytes cross the exec server egress bridge as a Task's do. The
output goes into a bounded log (64 KiB, launch proxy credentials redacted) with
begin and end markers per section, and the first failing section is reported by
name.

After setup succeeds the exec server stops every process started since setup
began (SIGTERM, a bounded wait, then SIGKILL) and syncs the disk, and the host
saves the disk as the setup snapshot in the per-owner disk cache described
above. Its key adds the owner principal, the assembled setup digest (every
section digest, including resolved artifact identities and the Space section)
the boot-section digest and the VM's network mode (`none` or `nat`) to the
owner, seal and disk size, so a snapshot built in a direct Space's NAT VM is
never reused by an open or locked Space. It does not name the Space, so Spaces
with identical setup and network mode share one snapshot. Every VM disk, a
background setup build's as well as a Task's, runs with
`VZDiskImageSynchronizationMode.fsync`, so a guest flush is an `fsync` of the
image file rather than a full sync of the host disk, and dpkg's flush after each
package stays cheap.
The snapshot is made durable before it is recorded:
`export_pack_cache` full-syncs the VM's disk image (`F_FULLFSYNC`) before it
clones it, full-syncs the clone and syncs the staging directory before it
answers, and only then does `seal_pack_cache` hash the clone and the Gateway
write the entry that publishes it. A crash before that leaves no entry, and a
background build's VM disk is never used again. Spans
`AppleVirtualizationSetupSnapshot.export` and
`AppleVirtualizationSetupSnapshot.publish` show the two steps in that order
for the setup a Task's VM runs, and for a background setup build under that
build's own root span, `vm-setup.prebuild`, with its `spaceId`,
`placeId` and `force`.
A changed key is never reused; the old entry leaves
through the owner's two-snapshot bound. Every Task allocates a
private copy. A template sealed without the `execScripts` marker
(`visor.script.v1`) cannot run setup or boot sections, and a Space with
a plan refuses its launches with `vm_setup_unavailable` until the template is
re-sealed. A section still running at the launch deadline aborts the launch
retryably without recording `vm_setup_failed`.
Boot sections run as root on every launch, behind that launch's Task egress,
before the workspace is materialized when a VM cold-boots from the snapshot
or from a ready VM, so daemons a boot section starts pick up the new launch's
egress credential. A VM a dependent Task takes over keeps its running daemons
and does not run boot sections again. A
boot section must therefore be idempotent: it may find its daemons already
running with an earlier launch's settings and must restart or reconfigure them.
A failing boot section fails that launch with `vm_boot_failed`.
Every setup section can download with `outer_vm_setup_fetch <https URL>
<path>`: it uses curl when the VM has it and apt's own downloader
(`/usr/lib/apt/apt-helper`) on a plain VM, through the setup egress proxy and
CA, and the section checks what it downloaded against its pinned checksum.
Setup sections that list runtime packs record each harness they install
with `outer_vm_setup_record_harness <pack id> <entrypoint> <path>`: the helper
prints the pack, the host-resolved version, the file's sha256 and its path on
stdout, and the host accepts the record only for the section's own artifact,
at that version, under `/opt/outer/harness/<name>/<version>/`. Any other
record fails the section by name. The records are saved in the snapshot entry
(`harnessInstalls`). Until 2026-11-19, while a harness could run in the VM,
every launch that used the snapshot also wrote them to
`/var/lib/outer/vm-setup/harness-installs.json` in the guest, and an in-guest
resolver served `harness.runtimePacks.resolve`/`spawn` from that file; no
harness runs in the VM now, so neither is made.
The trusted driver can also prebuild the snapshot without a Task
(`vmSetup.prebuild`): it allocates a fresh generation from the sealed template
with a packet-only workspace binding and the default place size under
the host memory budget, runs setup, saves the snapshot, and releases the VM
without running boot sections. A direct Space's prebuild runs in a `nat` VM.
Claude and Codex install through their plugins'
setup sections, and the prebuild produces the snapshot their Tasks reuse.
A prebuild that fails backs off before the next attempt, and one that failed in
a Space's own section waits for that section to change or for Rebuild. A Space
that joined another Space's build of the same setup shows that build's failure.
The plan follows the plugin build a Space holds, so a build the marketplace only
lists changes nothing until it is installed. Every host inspection retains its caller and configured host under
`native-host-recovery/apple-virtualization/`, and a Task's preparation, a
prebuild, a status check and a Space's macOS VM, after a gateway restart too,
read that retained state. When none is retained for the plugin build that runs,
as after an update of Outer or the plugin, the driver inspects the host first,
one inspection at a time, and reads what that retains. The status check peeks the snapshot's cache entry, so a
snapshot the owner's two-snapshot bound evicted reports `expired`. After a
VM restores from saved memory, the setup it reports names the setup snapshot,
not the memory save, so status freshness and the prebuild look at the
snapshot; with no snapshot kept, it reports none and the prebuild builds one.

## Guest internet through the cell egress broker

By default the VM has no direct network (network mode `none`): its only route
out is the gateway's cell egress broker, through its commands' proxy and through
Outer's network card (below). Before the invocation runtime spawns, the
host sends `egress_open` on `visor.process.v1`: the exec server starts a
loopback listener on `127.0.0.1:18080`, installs the launch's public CA in
`/usr/local/share/ca-certificates/outer-cell-egress.crt` and regenerates
`/etc/ssl/certs/ca-certificates.crt` from the original system roots plus that
CA, and adds the proxy (`HTTP(S)_PROXY`, `NO_PROXY` for loopback) and trust
variables (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`,
`GIT_SSL_CAINFO`, `NODE_EXTRA_CA_CERTS`) to the runtime's place. Each
accepted loopback connection becomes a bounded stream (at most 64 at a time)
that the host relays with `egress_exchange`, byte for byte, into the broker's
listener, which applies the Space's network posture, destination
classification, repository route credentials, and receipts. A fence rotation
closes the listener. An exchange carries up to 672 KiB of stream data each way:
the 1 MiB exec frame, less 128 KiB for the frame's own fields, base64-encoded.
One stream may fill a frame, and the host and the exec server each start a frame
with the stream after the one that led their last frame, so a busy download
never starves another stream. The exec server buffers up to 672 KiB per stream each
way.

Every `egress_exchange` names `waitMs` (25). When the exec server has nothing to
report, it holds its answer up to that long and answers as soon as a stream
opens, has data, closes or resets, or a held write finds room in its stream's
buffer. After an exchange that moved nothing, the host waits 5 ms, doubling up
to 100 ms while streams are open and 500 ms while the exec server has none, before it
asks again. Every exchange of a VM shares one channel with that VM's process,
script and workspace frames, so the hold stays short.

Exec server egress is a template capability. A template whose VM runs the
Gateway's own exec server, from the read-only Outer disk (`attachedExecServer`),
has the Gateway's egress, and an older one carries `execEgress: "visor.egress.v1"` in its sealed manifest.
The computer report carries it on the sealed disposition, and the profile
advertises the `network:exec-egress` device (which changes the profile
fingerprint). The
runner hands exec server egress to a launch only when the selected profile advertises
that device. A Task's VM is never started without the egress the Gateway bound
for it: when its place, its setup or its Attempt has exec server egress and the
sealed template lacks the marker, the prepare, the spare claim, the open and the
background setup build each refuse before any VM boots, with
`profile_unavailable` and a message that starts with `exec_egress_unavailable`
and says to reinstall the Apple release (a setup build also reports its setup
`unavailable` with that message). If the bridge gives up (a protocol or fence mismatch, or three failed exchanges in a
row), the host sends `egress_close` so guest clients fail fast, and reports a
`transport_failed` fault whose message starts with `exec_egress_failed`; the
runner fails the running Attempt with that code in `details.refusal`.

## Outer's network card

A VM in network mode `none` gets one Virtio network card when its release has
`visor-network` beside the helper, so a program that ignores the proxy
variables, such as Chrome, Safari, a native macOS app or `curl --noproxy '*'`,
reaches the web as commands do. `visor-network` is `packages/visor/network`,
adapted from Cua's network gateway (cua-netgw) on gvisor-tap-vsock: a user-mode
network on the host for one VM. The helper starts it for the place before it
builds the VM's configuration, waits until it listens, and hands Apple
Virtualization one end of a datagram socket as the card
(`VZFileHandleNetworkDeviceAttachment`), so the card's frames reach that process
and nothing else. Its files are in the place's `network` folder (`network.json`,
`names`, `ready`, `network.log`), its sockets in
`/private/tmp/visor-network-<uid>`, and it ends with the VM's card or with the
helper. A release without it starts VMs with no card, as before.

The card's network is `192.168.127.0/24`. The gateway, `.1`, answers DHCP and
DNS, so the guest needs no setting of its own: the Linux guest's `eth0` and the
macOS guest's Ethernet take `.2`, a default route and that DNS. DNS answers every
name with an address of its own range, `198.18.0.0/15`, and keeps the pairs in
`names`, so a VM restored from saved memory, which keeps its DNS cache, still
reaches the names it looked up; IPv6 and other record types get no answer. Every
TCP connection the guest opens goes out as `CONNECT <name>:<port>` through the
egress broker, the address itself for a connection made to an address, and is
reset when the broker refuses it. UDP reaches only that DNS, whatever address it
is sent to; QUIC falls back to TCP, and ping and raw sockets reach nothing.

The card has a launch and a listener of its own for each VM, which every Task
in the VM shares. The helper names its egress file, `network-cards/<digest of
the place>.egress` under the broker's state root; the driver hands it to the
Gateway with the prepared VM. The first Task to open the VM opens the card's
listener and the Gateway writes its proxy address there; each Task that opens
the VM after it joins that listener and writes the same address again; the
listener closes when the last of them closes its session in the VM, and the
next Task to open the VM opens a new one. Before 2026-12-08 each Task opened its
own and wrote it to the file, so the card followed the Task that opened the VM
last and refused every connection once that Task's session closed, though
another Task was still working in the VM. After the Gateway restarts the file
names a listener that is gone until a Task opens the VM. The Gateway logs a
connection the card refuses ("An app in a VM was refused the network by the
VM's network card."), at most one line a minute for each card, with how many it
refused in between, and the active member postures that set `webAccess`. The
card's launch carries no Task's saved passwords, repository routes, private
networks or `.outer` services, so the broker passes its connections through
without decrypting them and the guest trusts no extra certificate, and its
posture is the narrowest of the launches of the Tasks in the VM at that moment:
off when web access is off for any of them or no Task uses the VM, locked while
any is locked. Commands keep their own proxy, and with it their own attribution,
passwords and routes.

## Direct (NAT) network posture

A Space can opt into the `direct` network posture. It is never the default
(`open` is). The computer's capacity policy sets the most permissive network an
place may request (`networkMode: "nat"` permits direct; `none` refuses
it), the broker startup declares the allowed modes (`networkModes`), and each
place carries its own mode in its machine binding: a `direct` launch
requests `nat`, every other launch `none`. Only a `nat` place gets
exactly one `VZNATNetworkDeviceAttachment` (with a MAC derived from its machine
identity); the broker persists the mode with the place, refuses every
request whose mode differs from the persisted one, refuses every operation
except `release`, `observe` and `sample` for a mode its startup no longer
allows (`network_mode_unavailable`, for example a `nat` place after the
broker restarts with only `none`), and `sample` reports that place's
mode in its resource sample. Until 2026-11-19 `validate_launch` also compared
the running VM's devices with its mode; nothing sent it once no runner was
launched in the VM, and the operation is gone. The capability report advertises the `network:direct` device
when the policy permits NAT, which changes the profile fingerprint. The runner
reads the Space posture before placement: a `direct` Space resolves with the
isolation floor's direct-network denial lifted, placement accepts only a
profile advertising `network:direct`, and the launch's confinement admits
direct network. Admission refuses `direct` (`network_posture_unavailable`)
when an organization, Space, cell-class or artifact policy denies direct
network, or when the placed profile does not advertise it. A direct launch's
receipt claims `network.direct: "ambient"`.

In a `nat` guest visor-init (`visor.net=dhcp`) brings the interface up with
its own DHCP client against the vmnet DHCP server and writes
`/etc/resolv.conf` from the lease. It goes on asking in the background when
the first lease is slow, and renews the lease at half its lifetime for as long
as the VM lives. The broker's proxy and CA variables are still
set, so repository route credentials keep working, but traffic that ignores
the proxy leaves through the Mac's NAT unbrokered: it can reach the owner's
home network, services on the Mac and probably the tailnet, and nothing
records where it connected. Receipts record network posture `direct` with
egress `brokered_cooperative`, never `brokered_enforced`. A VM handed to a
dependent Task or kept ready is reused only for a launch with the same network
mode.

The broker protocol is `outer.apple-virtualization-broker.v10` (the guest's exec
server dials the helper over Virtio sockets and the helper hands each
connection's descriptor to the Gateway, so a Task's place session streams its
frames over the guest's own connections; since 2026-11-29 the helper no longer
opens a Virtio socket connection to the guest, serves no exec relay socket
(`execRelaySocketPath`) and takes no `bind_workspace`, `launch_attempt` or
`exec_exchange`, and a helper started without the Gateway's dial-in refuses
`prepare_place`; `save_machine` and `export_pack_cache` answer before the
digests, which `seal_pack_cache` returns; the template's exec server speaks
the `visor.*.v1` agent protocols, among them `visor.egress.v1` and
`visor.workspace.v1`, whose `fail` carries the reason a deferred open
failed, and its process spawn takes the arguments, environment and working
folder the Gateway sends with it). A helper that receives a startup frame for another protocol
version answers in the gateway's framing (`protocol_version_mismatch`), and the gateway reports any
helper frame of another version as a typed `protocol_version_mismatch` whose
message says to build the release from the gateway's source and install it
with `install:local-release`. A release installed before pack 0.28.0, whose helper hashes a grown disk in full before the VM boots and has no disk guard,
is outside the plugin's `^0.28.0` range: the VM install answers `Consumer requirement
outer.apple-virtualization.linux@^0.28.0 is unsatisfied` and no VM
starts until the owner builds the release from this source (`build:apple`,
signing, then `build:runtime-pack:archive`) and installs it with
`install:local-release`, which moves the old release to `previous-releases`.
A release's `release.json` version only has to satisfy that same range:
`install:local-release` and the release's configurator accept any `^0.28.0`
release (the pin `install:local-release` writes carries the release's own
version), and refuse
any other with `release_version_outside_range`, naming the release's
version, the plugin's range and the version this source builds. The broker,
exec workspace and exec egress protocol checks still guard a real
incompatibility. A configurator that refuses writes its typed refusal as one
line on stdout (`outer.apple-virtualization.configure-refusal.v1`: its code
and a message of at most 1024 characters) and exits 1. The Gateway decodes
only that line, never the configurator's stderr, logs "The installed Apple
Virtualization release refused to configure this provider: <message>" as a
warning, and attaching the Linux VM place to a Space is refused. A
configurator that writes no such line, as one in a release
built before 2026-10-20, gets "Admitted native runtime-pack configuration
failed." there instead.

## Disk accounting

Each Linux VM's disk is an APFS clone of `base.img` lengthened to its place's
disk size: the Space's `vmDiskBytes` (whole GiB, 64 to 256) or 64 GiB. It takes
room on the Mac only as the guest writes. The exec server, which starts from
the attached Outer disk, grows the guest's root filesystem to fill its disk
at boot (`EXT4_IOC_RESIZE_FS`; nothing when it already fills it). A place keeps
the disk size it was prepared with, so changing the Space's size affects only
new places. Setup snapshots and pack caches are made at 64 GiB, and a larger
VM restores one by cloning its disk and lengthening it. A disk grown from the
template or from such a snapshot is identified by
`outer.apple-virtualization.grown-disk.v1:<source digest>:<bytes>` hashed with
SHA-256, computed the same way by the Gateway and the helper, so a new VM's
disk is never hashed before it boots. A memory save is keyed by its place's
disk size, and hashing a snapshot or save reads its whole logical size.

Live capacity counts only free bytes: a VM is admitted while the state root
has more than `hostReserve.diskBytes` (2 GiB) free. While a VM runs, the
helper checks the state root's free bytes every 5 s; under that reserve it
pauses its running VMs, and once 1 GiB more than the reserve is free it
resumes the ones it paused. Each pause and resume is a Gateway log warning.
A Space's macOS VM keeps its image's 64 GiB disk and gets the guard only when
its macOS image carries a helper that has it.

## Per-Space VM size

Each Space may choose its VMs' memory and CPU count (`vmSize` in
`configure_place`, beside the Space execution settings; `null` keeps the provider default, which is the
capacity policy's `perPlace` size). The capability report advertises,
per profile, `placeSizes`: memory from 1 GiB up to host memory minus
`hostReserve.memoryBytes` (whole MiB), and CPUs from 1 up to logical CPUs
minus `hostReserve.cpuCount`. That range sits outside the profile fingerprint,
so it never changes the admitted profile or the restore compatibility
fingerprint. The gateway records the size each Task place
was admitted at: a fresh environment takes the Space's current size, and every
later Attempt, successor, or reload of that place keeps its recorded size
(a place allocated before sizes were recorded keeps the provider
default), so changing a Space's size affects only new places. The runner
host refuses a size outside the range with `vm_size_unavailable` and hands an
admitted size to the native host broker, which starts the helper with that
`cpuCount`/`memoryBytes`, the policy default size, and `hostMemoryBudgetBytes`
(host memory minus the reserve) and records the size in the recovery
enrollment. A VM provider whose profile advertises no `placeSizes`
(Firecracker) runs a fresh environment at its default size instead and the
runner logs a typed `vm_size_ignored` warning that names the Task. A
driver-side refusal (`policy_refused` for an out-of-range size, a
non-retryable `resource_exhausted` when even the default size exceeds the whole
host budget) crosses the host-control boundary with its code and retryability
intact. The profile also advertises `defaultAttemptCapacity` (the policy
default size) and, as `maximumAttemptCapacity`, the largest place the
range allows; gateway placement counts a Space-sized place as that many
default-size slots against the offered places and refuses a size above
the maximum. The helper persists each place's size,
builds its VM and checks the live devices against that size, refuses to boot
a place under a different size (`restore_image_incompatible`), and,
under the private-root capacity lock, refuses an allocation whose memory would
push the total across every allocated place past the budget
(`capacity_exhausted`, retryable). A place without a recorded size
counts at the policy default size, a manifest a concurrent release removed
mid-scan is skipped, and a manifest that is still present but unreadable
fails the allocation closed. The snapshot cache key carries only the writable
disk size, so VM size never changes it.

## Local release on this Mac

A local release is the published runtime-pack archive's contents in place, at
`$HOME/Library/Application Support/Outer/virtualization/release`:
`release.json`, the signed `visor-apple-helper`, the
`configure-apple-virtualization` configurator and the sealed template in
`linux/`. Build the template into `release/linux` and copy the signed helper
to `release/visor-apple-helper`, then build the archive with a
`localRelease`:

```sh
bun run build:runtime-pack:installer
RELEASE="$HOME/Library/Application Support/Outer/virtualization/release"
PROVISIONS="$HOME/Library/Application Support/Outer/runtime-packs/provisions"
bun run build:runtime-pack:archive '{"templateRoot":"'"$RELEASE"'/linux","helperPath":"'"$RELEASE"'/visor-apple-helper","installerPath":"'"$PWD"'/.build/runtime-pack/configure-apple-virtualization","outputRoot":"/path/to/runtime-pack","candidate":false,"localRelease":{"releaseRoot":"'"$RELEASE"'","provisionPath":"'"$PROVISIONS"'/outer.apple-virtualization.linux.json"}}'
```

That writes `release.json` and the configurator into the release directory,
checks every file against the archived release, and writes a machine-local
runtime-pack provision whose managed source is
`{ "kind": "local-directory", "path": "<release directory>" }`. The builder
writes it to a temporary file beside the target and renames it into place.

A release built anywhere else (for example into a scratch folder, with
`localRelease` pointing there) installs into the person's Application Support
in one step:

```sh
bun run install:local-release <built release directory> <runtime-pack-release.json>
```

It stages the release beside the live one, checks every file against the
runtime-pack report, and runs the staged configurator. Only then does it move
the old `release` to `virtualization/previous-releases/release-<time>`, put the
new one in place and replace the pin in `runtime-packs/provisions`. A refusal
at any step leaves the old release and its pin as they were. After a
successful install it deletes every older `previous-releases` entry, so only
the release it just replaced is kept; each one holds an 8 GiB sparse disk image
that takes about 400 MB on disk, and the output's `removedPreviousRoots` names
what it deleted.

Every Gateway on this Mac reads machine-local provisions from
`$HOME/Library/Application Support/Outer/runtime-packs/provisions`
(`${XDG_DATA_HOME:-$HOME/.local/share}/outer/runtime-packs/provisions` on
other platforms). The location is per user and independent of any Gateway's
runtime root, because this Mac's Gateways do not share one: the web dev runner
keeps its state under the checkout's `.outer`, the desktop channels under
`~/.local/share/outer/runtime` and `runtime-dev`, and the native CLI under
`~/.outer`. The desktop's Electron profiles live in `ai.outer.desktop` and
`ai.outer.desktop.dev`, so `Application Support/Outer` belongs to no Electron
channel. A machine-local provision replaces any product or plugin provision for
the same pack, so VM setup realizes the pack by cloning the directory into the
runtime-pack store and verifying every file digest, with no download.

Each provision file is read on its own. A file that cannot be read, is not a
valid runtime-pack provision, supplies any target from somewhere other than a
local directory, or supplies a pack that another file also supplies is ignored
with a warning that names it; only that pack becomes unavailable, and every
other provider's packs keep their product and plugin supply.

Publication uploads the archive and puts the same provision in the product
distribution with only the source swapped: pass `sourceUrl` instead of
`localRelease` and the report's `provision` carries
`{ "kind": "https-archive", "url": ..., "bytes": ..., "sha256": ... }` with
the identical file list. The archive is written without sparse-file or
extended-attribute records, so the Gateway's streaming extractor realizes it
member by member.

New validation journeys must exercise the installed release through the public
environment driver operations, following the end-to-end-only policy in the root
`AGENTS.md`. The previous physical VM test suite has been removed.

## Provider binding (`src/provider.ts`)

`createAppleVirtualizationPlaceLayer` reads the computer
configuration (`AppleVirtualizationProviderConfigurationSchema`: computer id,
gateway instance ref, private state root, helper path, attestation policy,
template roots per guest platform, capacity policy) from the provider's
service settings, observes the helper with `codesign`, and provides
`PlaceProvider`. Without a configuration, or when the helper
cannot be observed, every operation refuses with `provider_unavailable`.

- `capabilities` runs the computer probe (host floor, helper attestation, sealed
  templates, live helper preflight, live capacity) and reports the offered
  profiles. A probe older than 60 s is repeated before it admits a launch; a
  capability read of a probe older than 30 s gets that probe while a new one
  runs in the background. The host keeps the configure child's provider
  configuration until the release's manifest or helper changes or the pack is
  granted again, so the background inspection does not run the child, which
  hashes the template.
- The Task place lifecycle owns the VM, the Task's place sessions in it,
  and host capacity. No harness runs in the VM: every Task thinks on its Space's
  manager computer and calls into the VM as a place, so nothing of the Task's
  processor is checkpointed in the VM. Eviction closes the physical resources
  before releasing capacity.
- The Linux VM place declares `warmMinutes: 5`: a Task's place in its VM
  is kept for five minutes after the Task's last call there, so its next call
  runs in the same VM while the Folders it shares and how it shares them
  stay the same, and a call after that restores a new one. The kept VM's memory still counts against
  the host budget, and when a new VM needs the room the oldest kept VM is
  released first.
- A declared standing root that is always warm (`warm: "always"` in its
  declaration) is prepared when its Space starts. Placement selects one connected, eligible place; only
  that place prepares a Task-owned VM. An explicit unavailable Task
  place waits. Changing placement or opting out releases the idle VM.
- Prepared VMs are recorded in `native-host-parked/apple-virtualization/`, so
  the broker releases resources the gateway left behind before accepting new
  preparation requests. Failed cleanup remains recorded for recovery.

Registering the provider into platform-default selection is AIE-413; the
plugin ships dark (`enabledByDefault: false`).

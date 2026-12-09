# Apple macOS VM

Runs Tasks in macOS guests on an Apple-silicon Mac, as the place
`apple-virtualization-macos` with the guest profile
`apple-virtualization-macos-arm64`. A Mac runs at most two macOS guests at a
time, across every app. macOS is never hosted on the release server: the plugin
installs the guest on the Mac from Apple's restore image when it is first attached.

This plugin holds what only macOS needs: its identity, its driver catalog, the
template builder and the seal. The signed broker and the rest of the VM runtime
are shared with the Apple Linux VM plugin,
`place-apple-virtualization`, and imported from its
`./shared/*` exports. Each plugin installs on its own and has its own runtime
pack: this one is `outer.apple-virtualization.macos`.

## Setting itself up

Enabling the plugin on a Mac starts its setup, and so does attaching the
place to a Space. The app shows each step on the Computers page and in the
Space's place settings. A real run downloads about 27 GB and takes about 26
minutes on a fast connection.

This plugin hosts only its tools, the runtime pack
`outer.apple-virtualization.macos-tools`, about 50 MB, which holds the signed
broker, `visor-network` (the VM's network card, see Network), the installer
and `visor-macos-template-builder`. The Gateway
then runs the builder's `build` command, which works in
`~/Library/Application Support/Outer/virtualization/macos/build` and needs about
66 GB free while it runs, or about 40 GB when the Mac already holds that macOS's
restore image:

1. Asks Apple for the newest macOS this Mac can run, and writes its version,
   build and address to `build-state.json`.
2. Downloads the restore image, about 26 GB, into
   `virtualization/macos/restore-image`. It resumes from what is already on disk
   and checks the SHA-1 Apple's catalog gives for it. The restore image stays
   there after setup, so setting up the same macOS again checks the kept one
   against that SHA-1 and downloads nothing. Once a newer macOS's restore image
   is downloaded and checked, the older one is deleted, never before, so the Mac
   keeps one.
3. Installs macOS, boots it until it has laid out its Data volume, and writes the
   guest offline.
4. Boots it once more, with a network device for this boot only, runs the script
   the Gateway hands it with `--guest-tools-script`, which installs the tools
   below, and shuts it down clean.

`build-state.json` records each finished step, so a run that stopped, or a
Gateway that restarted, carries on from there. With too little free disk the
place says Needs setup and how much it wants. Set up, or Retry after a
failure, runs setup again. A release outside this Outer's `^0.30.0` does not
count as built. One from `^0.29.0` keeps its macOS image: Set up copies the tools
pack's broker, `visor-network` and installer into it, writes its
`release.json` and its provision again with the image's recorded digests, and is
done in seconds, with no download or build. An older one builds the image again.
While the release server offers no macOS setup tools of this Outer's, the place
says so and names the version the computer holds. The Gateway then seals what the builder left, installs
it as a local release under `virtualization/macos/release`, writes that release's
provision, and removes the build folder. Setup peaks at about 60 GB of disk and
settles at about 57 GB, the image and the kept restore image. The running builder ends when its Gateway ends, and a VM
it had open goes with it.

## Tools in the image

Every VM has much of what a Linux VM's base tools hold, from three places:

- **Apple's Command Line Tools:** `git`, Python 3.9, `clang`, `make` and Swift, at
  the newest version Apple's update server offers. It is a download of about 520 MB
  that takes about 3 minutes and adds 2 to 3 GB to the image. macOS itself has
  `curl`, `jq` and `unzip`.
- **Pinned downloads:** Node and Bun at the versions the Linux image pins, whose
  macOS addresses and SHA-256s sit beside its pins in `VM_BASE_TOOLS_MACOS`, and
  ripgrep, all in `/usr/local`.
- **Homebrew:** a pinned release and commit in `/opt/homebrew`, owned by the guest's
  `aster` user. A Brewfile then installs `ffmpeg` and `xz`. Homebrew has no way to
  pin a Brewfile's versions, so those two are whatever is current when a Mac runs
  setup. Its `ffmpeg` is a GPLv3 build.

The pinned downloads and Homebrew take about a minute and about 650 MB. Each Mac gets
all of this from its source, and the release server never hosts it; the licence for
Apple's tools does not allow redistributing them. The plugin's description names
them and gives the address of Apple's terms, and each step's message says what it
is installing.

`src/guest-tools.ts` writes the script. It reaches the guest through the `outer-boot`
share, since the exec server refuses an argument over 4 KB, and runs in the
background, since it refuses a command longer than 120 s. It appends `step <name>`
lines, then `installed` or the reason it failed, to a status file the builder reads
every 5 seconds.

Apple documents only a dialog for installing its tools. Setup uses the unattended
route Homebrew's installer also uses: with the flag file
`/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress` present,
`softwareupdate --list` offers the tools by a label that names their version.

If Apple offers no tools after 8 tries, a download fails or does not match its pin,
Homebrew cannot install the Brewfile, a tool does not run, or the script is still
going after an hour, setup fails and says why. Retry starts again from the patch
step, with the macOS download kept.

## Homebrew in a Task

A Task's commands run as root, and `brew install` refuses root, so
`/usr/local/bin/brew` is a wrapper that runs Homebrew as `aster`. It gives Homebrew
a copy of the Task's certificate bundle and its proxy variables, and turns analytics
and automatic updates off. It stays in the current folder if `aster` can read it and
otherwise works from `aster`'s home, where a relative path means something else.
`/opt/homebrew/bin` follows `/usr/local/bin` on a macOS VM's PATH, so the wrapper
wins over the real `brew`, and the read-only Outer disk's `bin` comes last (see
The desktop). What a Task installs stays in that VM. From the dial-in change until
2026-12-01 a Task's commands took the Linux guest's PATH, `HOME=/root` and
`LANG=C.UTF-8` instead, so Homebrew's programs were found only by their full
paths.

## Removing it

Remove on the Computers page takes the macOS VM off this Mac once no Space is
attached to it: the image, the kept restore image and any unfinished build, every VM's disk and the
records of the Spaces' VMs, saved memory and setup snapshots older Outers left,
the record of parked VMs, and the landed packs. A VM still running keeps running,
and its files go when it stops. Setting up again starts from the download.

The tools pack is published with the other VM packs by
`bun run release:local:plugins`. To try setup without a feed, `bun run
install:local-tools` installs the tools from local builds as a machine-local
provision.

## Building a template by hand

visor's Swift package in `packages/visor/apple` builds the
`visor-macos-template-builder` executable (`bun run --cwd packages/visor
build:apple`, then `bun run --cwd packages/visor sign:apple`). Its `build` command runs the
steps above in order. Most also have a command of their own:

- `install` loads the restore image and installs macOS into a new sparse
  `base.img`, writing `aux.img`, `hardware-model.bin` and
  `machine-identifier.bin` beside it.
- `first-boot` boots it once and stops it, so macOS lays out its Data volume.
- `patch` attaches the stopped disk and writes the guest offline, with no root
  on the Mac: the `aster` user with a random password that is never kept,
  auto-login, no sleep, the exec server's LaunchDaemon and launcher, the desktop
  runner with its privacy grants (see The desktop), a `synthetic.conf` line that
  gives the guest `/workspace` on its Data volume, and an `fstab` line that keeps
  the guest from mounting the read-only Outer disk itself (see The exec server). It takes the guest's version and build
  (`--guest-version 27.2 --guest-build 26B123`). It is adapted from Lume, whose
  licence is in the repository's `NOTICE`.
- `boot` boots the template with the read-only Outer disk it is given
  (`--attached-disk`), writes `--exec-port` into the guest's `dial` file, waits
  until the guest's exec server dials its host for its credential and reports
  `exec_server_dialed`, then holds the guest until `--hold-seconds` pass or
  `--stop-file` appears, to check a guest by hand. No Gateway takes that
  connection, so nothing runs in the guest.

Boot a patched guest once and shut it down from inside with
`/sbin/shutdown -h now`. `bun run seal:template` then seals it and installs a
local release that holds only it, with its provision. Setup finds that provision
and does not build, though it still lands the tools pack the plugin declares, so
a Mac with no feed needs `bun run install:local-tools` as well. A guest made this
way has none of the tools above, since only the `build` command installs them.

## First login

macOS treats an account as new unless `~/Library/Preferences/loginwindow.plist`
records the OS version it last logged in on. A new account gets Setup Assistant's
per-user flow in place of its desktop, so `patch` writes that file, and marks
every Setup Assistant pane seen as well. Its two number stamps are
`major << 24 | minor << 16 | patch << 8` and, for a build like `26B123`,
`26 << 21 | (B - A) << 16 | 123 << 5`, plus 1 for a trailing `a`.

## Reading shared folders

A macOS guest has no kernel command line, so a read-only Virtio file-system
device tagged `outer-boot` carries the port its exec server dials in on, in a
`dial` file, and a `scope` file the LaunchDaemon's launcher waits for and still
passes as `--fence-scope`. The exec server ignores that word and the launcher's
`--cid` and `--port` (2026-11-30): it listens nowhere and keeps its fence in
memory, so a template built before then boots as one built after.

The settle step of `build` takes the guest's connection the way the helper
does for every macOS VM: the Gateway mints a dial-in place for the build and
hands the builder its credential and sockets as one JSON line on stdin, never
in its arguments; the builder writes the dial port into the `dial` file, gives
the guest its credential once on vsock port 10243 and hands each connection the
guest dials on 10242 to the Gateway, then reports `guest_dialing`. Once the
guest has joined, the Gateway answers on stdin with the place's fence, and the
builder admits itself and runs the tools script through the Unix socket the
Gateway serves for that place, so nothing in the guest is reached from the
host. From 2026-11-29 until 2026-11-30 the builder did not compile, since its
settle step still connected to the guest from the host.

macOS refuses every read on a Virtio file system, root's too, unless the privacy
database gives the reader's responsible process Full Disk Access
(`kTCCServiceSystemPolicyAllFiles`). The other service it asks about,
`kTCCServiceSystemPolicyNetworkVolumes`, is answered per login session, so it
cannot answer a daemon. `patch` writes the grant into the guest's system
`TCC.db` offline for the exec server's path on the read-only Outer disk,
`/usr/local/lib/outer/attached/exec-server/outer-exec-server`, whose children
inherit it, and for `/bin/sh`, which runs the launcher; SIP stays on.

## The exec server

The image holds no Outer exec server or runtime. Every macOS VM the Gateway
starts, and the VM the build boots to install the tools, gets a second,
read-only disk: an HFS+ volume named `OuterAttached` holding this Gateway's
darwin exec server and runtime, `bin/outer-desktop` (see The desktop) and
`shims/nohup`, which the Gateway makes once per build with
`hdiutil makehybrid` (the Apple Linux VM plugin's `src/attached-disk.ts`). The
builder takes it as `--attached-disk`, and `template.json` says
`attachedExecServer: "outer.attached-exec-server.v1"` and names no exec server.
The LaunchDaemon's launcher mounts the volume read-only at
`/usr/local/lib/outer/attached` (the `fstab` line keeps Disk Arbitration from
mounting it under `/Volumes` first) and starts
`/usr/local/lib/outer/attached/exec-server/outer-exec-server` with
`--attached-root`, where the exec server finds the runtime without an upload. A
VM with no such disk logs why and its exec server never answers. The exec server
links `/usr/local/sbin/outer-exec-server` to itself, the path the Gateway starts
a read-only command by (`/usr/sbin` is on the sealed system volume), and its
read-only mode runs the command under `/usr/bin/sandbox-exec` with a deny-default
profile that reads everything and writes only `/dev/null`, as Local Computer's
read-only commands are run on the Mac.

A Task's commands start under the exec server's LaunchDaemon, outside any login
session, and Apple's `/usr/bin/nohup` asks launchd to detach it from the console
before it runs anything, which fails there with "can't detach from console: No
such process" and exit status 127. A Task's PATH therefore starts with
`/usr/local/lib/outer/attached/shims`, which holds only `nohup` (the Apple Linux
VM plugin's `src/macos-nohup-command.ts`): it appends to `nohup.out`, or
`$HOME/nohup.out`, when its output is a terminal, sends error output there too
when that is a terminal, ignores SIGHUP and runs the command in its place.
`/usr/bin/nohup` by its full path, or after a login shell has put `/usr/bin`
first, still fails.

## The desktop

The guest logs `aster` in to its desktop when it boots, but a Task's commands run
as root in the system session, outside that desktop, and macOS charges a screen
capture or a synthetic event to the process responsible for it, which for a
Task's commands is the exec server. Before 2026-11-18 nothing else could reach
the desktop: `screencapture` answered "could not create image from display",
inside the desktop's session too, and macOS recorded a refusal for the exec
server in `TCC.db`.

`patch` installs a desktop runner, a copy of the builder at
`/usr/local/libexec/outer/outer-desktop-runner`, and grants it Screen Recording,
Accessibility, event posting and Full Disk Access in the guest's `TCC.db`, the
same way it grants the exec server Full Disk Access. Whoever needs the desktop
starts it, as the logged-in user, with `launchctl submit -l
ai.outer.desktop-runner` in that user's GUI domain, so that launchd starts it in
the desktop's session and macOS can name it. It has to be both. A capture
charged to a process outside that session, such as the exec server or a root
daemon, works, but `replayd` cannot resolve that process, so it shows "is
requesting to bypass the system private window picker" over the desktop at every
capture and no approval quiets it. A LaunchAgent would be resolved too, but
macOS then shows an "App Background Activity" notice that stays on the desktop
until someone dismisses it. When it starts, the runner records in its user's
`replayd` approvals (`ScreenCaptureApprovals.plist`, keyed by its path, with
`kScreenCaptureApprovalLastAlerted` set far ahead) that it may capture the
screen, and restarts `replayd` the first time so the approval is read. It
listens on `/private/tmp/outer-desktop-<uid>.sock`, which only that user and
root can open. A line `{"argv": ["/absolute/program", ...]}` starts that program
as the runner's own child and is answered `{"pid": n}` or `{"error": "..."}`.
Cua Computer Use's relay starts the runner and, through it, its driver, in Cua's
embedded mode (`CUA_DRIVER_EMBEDDED=1`), which keeps the driver in the runner's
responsibility so that macOS answers it with the runner's grants. Without it Cua
Driver 0.57.0 relaunches itself as its own responsible process, and macOS then
asks about `com.trycua.driver`, which the image does not grant. The
driver then runs as the desktop's user and answers only that user, so the relay,
which runs as root, reaches it through `sudo -u`. `screencapture` in a Task's own
shell still answers "could not create image from display".

`outer-desktop <program> [arguments...]` runs a program on the desktop from a
Task's shell. It is a zsh script on the read-only Outer disk
(`/usr/local/lib/outer/attached/bin`, last on a Task's PATH), written by the
Apple Linux VM plugin's `src/macos-desktop-command.ts`, so it reaches every
image with the Gateway that carries it. It finds the program on the Task's PATH,
starts the runner as Cua's relay does when its socket is missing, and asks it to
start `/bin/zsh` with a script in a folder of its own under `/private/tmp`, given
to the desktop's user: the script loads the Task's variables (not `HOME`, `USER`,
`TMPDIR` or Outer's own), removes them, runs the program in the Task's current
folder with its output into two named pipes, and writes its exit status. The
command passes the pipes on to its own standard output and error and exits with
that status, 128 plus the signal's number for a program a signal ended. The
program's input is empty. An interrupt, a termination or a hang-up sent to the
command goes to the program's process group, so ffmpeg stopped with `kill -INT`
finishes its file; the pipes' readers ignore those signals, so the program can
still write while it stops. If the command itself is killed, the script sees it
gone within a second, sends the program SIGTERM and removes its folder.

The program runs as the desktop's user, which cannot write a Task's folders
(root's, the Task's own mode 700). The command gives that user an access-control
entry that lets it write the current folder and every folder or file its
arguments name, an `--option=path` value included, when they are inside
`/workspace/outer-folders`, inherited by what is made in them, and one that only
lets it pass through each folder above them in the Task's folder. Nothing outside
`/workspace/outer-folders` is touched, and the entries stay for the Task's
folder's life. What the program writes is the desktop user's and readable by
root. A file to send goes in `$TMPDIR` or a Folder: `send_message` takes
`temporary/<name>`, never a path at the Task folder's top. A Task's `$TMPDIR` is
a short link in root's private `/tmp/outer-0`, which the desktop's user cannot
pass through, so the command turns a path through that link, as an argument, an
`--option=path` value or the current folder, into the same path in the Task's
`temporary` folder (`$OUTER_TASK_TEMPORARY`) before it grants and runs:
`outer-desktop screencapture -x "$TMPDIR/shot.png"` writes the Task's
`temporary/shot.png`. The Task's certificate bundles (`SSL_CERT_FILE`,
`CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO` and
`NODE_EXTRA_CA_CERTS`) are in root's private `/private/var/lib/outer`, so the
command copies each into the call's folder and points the variable at the copy,
and `outer-desktop curl https://…` trusts what the Task's own `curl` trusts
instead of failing with error 77.

`outer-desktop open -a Safari <address>` opens the page on the desktop, and a
JavaScript for Automation script that only reads AppKit runs, but AppleScript
that sends Apple Events to another app, such as `tell application "Safari"`,
waits on macOS's Automation prompt, which the image does not answer and no one
can, so a Task drives apps with Computer Use's tools instead.

A screen recording cannot be made with ScreenCaptureKit's recorder in the VM:
`screencapture -v` started through the runner never finishes, and Cua's
`start_recording` with `record_video` fails with "SCRecordingOutput failed to
write the recording: Failed due to failure to process first sample buffer".
`ffmpeg -f avfoundation -i "Capture screen 0:none"` started through the runner
records the screen, so a Task records with `outer-desktop ffmpeg -f avfoundation
-i 'Capture screen 0:none' -t <seconds> -pix_fmt yuv420p "$TMPDIR/<name>.mp4"`.
ffmpeg says the screen does not offer `yuv420p` and takes `uyvy422`, which is
fine. The plugin's prompt section tells a Task's agent all of this.

A template sealed since then records `guestDesktop` in its manifest. An older one
still runs Tasks, but its place declares that it has no screen and says to
remove the macOS VM on the Computers page and set it up again, which downloads
macOS again.

## Network

A macOS VM running Tasks has no direct network. Its commands reach the
network through the Gateway's egress broker, as a Linux VM's do: the exec server listens
on the guest's loopback and relays over vsock, and commands get `HTTPS_PROXY` and
the certificate variables. Their bundle is the guest's `/etc/ssl/cert.pem` plus the
broker's authority; the guest's own file is left as it is. The place's web
access decides what the broker lets through, and bypassing the proxy reaches
nothing. A service the Space names gets a loopback alias, since macOS, unlike
Linux, answers only on the addresses it is told about.

Tools that read those variables work, such as `curl`, `git` over HTTPS, Python's
`urllib` and `pip`, `fetch` in Node and Bun, `npm`, `bun add` and `brew`. Apple's own
networking ignores them, so everything else goes through Outer's network card, the
same card a Linux VM has (the Apple Virtualization plugin's README, Outer's
network card): macOS sees an Ethernet connection with an address, a default
route and DNS, and URLSession, `nscurl`, Safari and native apps reach the web
through the egress broker under the place's web access. Before 2026-12-01 the VM
had no card, so they reported the Internet as offline, and Safari opened through
Computer Use showed "You Are Not Connected to the Internet".

## A Space's macOS VM

A macOS VM is a place a Space keeps, not one a Task starts. Attaching the macOS
VM to a Space makes the Space's own VM, a copy of the image on a disk of its
own, boots it, and runs the Space's setup script in it once. It stays on while
the Space attaches the place, and its Tasks run in it as they would on a
computer. Removing the place from the Space shuts the VM down and deletes its
disk.

The place's settings in the Space choose how many VMs run for it, one (the
default) or two, the most a Mac runs across every app. With two, a Task goes to
the one running fewer Tasks, counted as each Task is given its VM, among the
VMs that have run the Space's setup, and a Task goes back to the VM it last ran
in while that VM runs. A second VM runs the setup as soon as it
is up while the Space's Tasks go on in the first. Going back to one sends new
Tasks to the first VM; within seconds the second lets go of the Tasks only kept warm in
it, and shuts down and deletes its disk once the Tasks running in it finish,
saying so in the settings meanwhile. Reset this VM shuts the Space's VMs down, deletes
their disks, makes them fresh from the image and runs the Space's setup again;
what Tasks installed or left in them is lost. It is done on the Mac that runs
them. The settings also show each VM's state, how many Tasks run in it and why
it is not running when it is not. A VM made from a macOS image this Mac no
longer has cannot start: once the image changes, the settings show it as Can't
start with that reason, the place's row reads Can't start, Outer does not try to
start it again, and a program whose `run()` names it fails with that reason;
Reset this VM makes it again from the current image.

Up to 8 Tasks run at once in each VM at the default VM size, and fewer at a
larger size, which counts each Task by the size; more wait for room. Each Task
runs in the VM as a process of its own beside the others: its runner
starts from the read-only Outer disk, its Folders are copied into a folder of
its own under `/workspace/outer-folders` and merge back as before, and its
commands reach the web through an egress port of its own, under the Space's
network setting. Commands run as root with no sandbox inside the VM; the VM is
the boundary. A Task's runner stays 30 minutes after its turn, so its next turn
starts at once; then the runner stops and its copies are removed. A reviewer's
read-only command runs on the Mac under `sandbox-exec`, in a read-only copy of
the Task's Folders, as it did before. The Task folders of a
Space's Tasks that run in the VM sit under one folder on the Mac, which the VM
mounts while any of them runs. A Task that runs on the Mac and opens the VM
during its turn shares its own Task folder alone, so the VM reaches no other
Task's folder through it; until 2026-12-08 it shared the folder that holds every
Task folder on the Mac, which overlapped that Space folder and made it wait on
any Task in the VM. A folder on the Mac that a Task needs is shared with the VM
while the Task runs and let go when it leaves; a folder already shared, or
inside one shared with the same access, is used as it is, so no folder is
reached through two shares at once. A Task whose folder holds a folder another
Task shares, or would share it with other access, asks that Task to leave the
VM: a Task with no turn running leaves within seconds, its copy kept, and one
with a turn running, or a terminal open in the VM, leaves when that ends. The
Task waits for that, up to 10 minutes, as it does when all 8 of the VM's share
devices are in use, and reads "Waiting on its VM" while it waits, with the
reason and the Tasks that hold what it needs; `read_task` gives the same as its
`waiting`.

There are no per-Task VMs, spare VMs, saved VM memory or setup snapshots for
macOS. The Space's setup runs in the VM itself, and the VM records which setup
it ran, so a changed setup runs once more in the VMs that have not run it. A VM
made to reach the web through Outer keeps that network until it is reset, and
one made with the Direct network keeps its own; a Space that changes between
them resets the VM to take the new setting.

## After a Gateway update, and when the Gateway stops

A VM's broker is a child of its Gateway, so the VM stops when the Gateway
stops. The Gateway first flushes and pauses it, and its disk is kept. When the
Gateway starts again, after an update or not, it boots each attached Space's VM
from its disk with this Gateway's read-only Outer disk attached, so what Tasks
installed stays and the VM runs the new Outer. A Task sent while the VM boots
waits for it, about 40 seconds. A broker that finds a place's record saying it
still runs, because its Gateway ended without stopping it, boots it anyway,
holding a lock on the place's folder so no two brokers run one disk.

A VM that stops by itself, whose broker exits or reports it no longer running,
is noticed within 5 seconds and started again from its disk. Outer does nothing
of its own when the Mac sleeps or wakes: the VM is suspended with the Mac, and
if it is no longer running after the wake it is started again that way. That a
VM stays up across the Mac's sleep has not been tried.

When macOS refuses to start a VM because two are already running, the Space's
settings and the Task say so and name the Spaces whose VMs Outer runs, or
another app. Outer stops no other VM to make room. The next change to the
Space's places, the next Task, or the check every 5 minutes tries again.

The VMs' records are in the Gateway's data folder under
`standing-vms/apple-macos`, and their disks in the provider's private state
root under `places`.

While the Mac is locked, a VM still boots; only restoring saved memory needed
the Mac unlocked, and a Space's VM saves none.

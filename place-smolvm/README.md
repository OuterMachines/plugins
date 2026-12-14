# SmolVM Place

Install **SmolVM** from the plugin marketplace, enable it in a Space, and attach it under Places. Attaching it keeps the existing default. A program can select the guest with `await run("uname -s", { place: "smolvm" })`.

The driver downloads the pinned SmolVM release on first use, checks its SHA-256 before extraction, and pulls Ubuntu 24.04 by OCI digest. It uses a private machine store. It does not read an existing SmolVM installation or import machines. A cold start needs access to GitHub release downloads and Docker Hub. Space setup may also fetch packages through Outer's proxy.

The driver verifies the pinned Ubuntu image for the host architecture and caches the blobs in its private store. It prepares a local archive from those verified blobs at initialization. Starting a fresh guest uses that archive without making a registry request for every job.

Each guest has two CPUs, 2 GiB of memory and an 8 GiB storage disk. The driver uses copied-in folders. It starts a branchable Ubuntu machine without a network interface, builds a separate machine for each verified Space setup, then restarts that machine before branching Tasks from it. The running setup process and its lease never become part of a Task. Outer reaches each new guest through a forwarded Unix socket. The exec server checks its lease and runs the standard workspace, command and brokered network protocols.

Space setup installs the shared Linux base tools once per template, including Git, Python, Node.js, Bun and FFmpeg. With VM Desktop enabled, Tasks can use `record-screen` immediately.

The driver deletes Task machines on release. Prepared templates live for the lifetime of the driver. On macOS, the driver keeps the templates’ memory files in its own temporary directory and clears it after deleting the machines. After an interruption, the driver removes stale machines and temporary files before creating new ones. The plugin does not provide direct networking or writable host mounts.

## Disposable compute jobs

In a program, use `await place("smolvm").run(["uname", "-s"], { sandbox: true })` to run a finite command in a fresh guest. Add `detached: true` to get a receipt and call `wait(handle)` later. Each job starts from the pinned Ubuntu image with the fixed guest size above. It receives only declared inputs and returns declared outputs through Outer. It has no Space setup, runtime packs, Task workspace or network access. The guest connects through a private Unix socket bound to the reservation. The driver deletes it when the job finishes, is canceled or expires.

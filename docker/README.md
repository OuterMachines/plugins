# Docker

The Docker plugin (`docker`) runs Docker inside the Linux VMs that Apple
Virtualization Spaces use. It is off by default. It adds no tools, providers or
processors: it contributes one VM setup section and one VM boot section, and
the gateway adds both to every Space's VM setup plan while the plugin is
installed and enabled. Nothing in Outer's core knows about Docker; the plugin
only uses the generic VM setup mechanism.

## What it does

The setup section runs once per setup snapshot, as root, before the Space's
own setup section:

- installs `docker.io`, `docker-buildx`, `docker-compose-v2`, `iptables` and
  `socat` from the Ubuntu 24.04 archive and switches `iptables`/`ip6tables` to
  the legacy backend;
- on a kernel that loads modules (the Apple Linux VM's Ubuntu kernel), first
  installs `linux-modules-extra-$(uname -r)`, then loads the modules Docker
  needs (`overlay`, `br_netfilter`, `bridge`, `veth`, `nf_conntrack`,
  `nf_nat`, `ip_tables`, `iptable_filter`, `iptable_nat`, `xt_conntrack`,
  `xt_addrtype`, `xt_MASQUERADE`); if a module is still missing, setup fails
  with a message that names it. A kernel with no `/proc/modules` or no
  `/lib/modules/$(uname -r)` (a Firecracker VM's visor kernel, which builds
  all of them in) gets no module package, and setup checks instead that
  overlay, `ip_tables`, `nf_conntrack` and `br_netfilter` are there;
- writes `/etc/docker/daemon.json` (`overlay2` storage, the `local` log driver,
  no IPv6 NAT, a five-second shutdown timeout so dockerd stops inside the setup
  quiesce window);
- mounts cgroup2 at `/sys/fs/cgroup`, starts `dockerd` in the background and
  waits up to 60 seconds for `/var/run/docker.sock` to answer, so the Space's
  setup section can pull or build images into the snapshot;
- writes the Docker client proxy defaults (the `proxies.default` entry of
  `~/.docker/config.json`) for root and for every login user (uid 1000 and
  above), and adds those users to the `docker` group.

When setup finishes, Outer stops every process setup started (dockerd
included) and syncs the disk before it saves the snapshot. As that happens, the
plugin removes the setup launch's proxy entries from the Docker client configs
(`~/.docker/config.json`), so those files in the snapshot do not keep the setup
proxy credential. The removal runs whichever order the setup processes are
stopped in. It covers the client configs only: a container that a setup
section creates keeps the proxy place Docker gave it, and a stopped
container is saved in the snapshot with that place.

The boot section runs every time a VM starts, whether it cold-boots from the
snapshot or wakes from a suspended checkpoint, so each launch brings dockerd
and the client configs up with its own proxy credential. It mounts
cgroup2 if needed, loads the modules (failing with their names if any is
missing), starts `dockerd` with the Task's egress proxy variables and the
system CA bundle (which includes the egress broker's CA), waits for
`/var/run/docker.sock`, and rewrites the client proxy defaults and `docker`
group membership for root and every login user. Tasks run as root today; a
non-root Task user created by the Space's setup section gets socket access
through the `docker` group. dockerd's log is `/var/log/outer-docker/dockerd.log`.

## VM size

Docker images, layers and containers share the VM's memory and disk. The
default VM size is enough for small containers only. Raise the Space's VM
memory (and CPUs) in the Space's VM settings before running real workloads,
such as a database plus an application server, builds, or Compose stacks.

## Pre-pulling images

Images pulled during setup are saved in the setup snapshot, so every Task in
the Space starts with them. Pull them from the Space's own setup section, which
runs after the Docker section while dockerd is still running:

```bash
docker pull postgres:16
docker pull redis:7
docker build -t my-app-base /path/to/context
```

Keep the Space setup section to pulls and builds. If it runs a container (for
example to seed a volume), `docker rm` that container before the section ends,
so the snapshot keeps no container carrying the setup launch's proxy
credential.

A changed Space setup section, or a new version of this plugin, builds a new
snapshot. Pulls at Task time go through the network posture described below.

## Networking

Containers use Docker's default bridge network. What they can reach follows
the Space's network posture:

- `open` (the default): the VM has no network device, and containers reach the
  internet only through the cell egress broker. The Task's
  `HTTP_PROXY`/`HTTPS_PROXY` point at the broker's loopback listener, which a
  container cannot reach, so the plugin relays that port from the `docker0`
  gateway address (normally `172.17.0.1`) to the loopback listener with
  `socat`, and the client proxy defaults give containers
  `HTTP_PROXY`/`HTTPS_PROXY` on the gateway address. Their `NO_PROXY` is the
  broker's value plus Docker's default address pools (`172.16.0.0/12` and
  `192.168.0.0/16`), so container-to-container traffic by address stays on the
  bridge. Clients that do not understand CIDR entries in `NO_PROXY`, and
  requests to other containers by Compose service name (for example
  `http://api:3000`), still go to the broker, which cannot resolve them: set
  `NO_PROXY`/`no_proxy` in the Compose file to include the service names.
  Every request is subject to the broker's policy and receipts;
  traffic that ignores the proxy has no route out. Where the broker terminates
  TLS (repository routes, for example), the certificate it presents is signed
  by the launch CA, so a container that makes such requests should trust
  `/usr/local/share/ca-certificates/outer-cell-egress.crt`, for example by
  mounting it read-only and running `update-ca-certificates`, or by pointing
  `SSL_CERT_FILE` at it.
- `locked`: no egress proxy is set, so containers get no proxy settings and
  have no network at all.
- `direct`: the VM has a NAT network device, so containers get the plain
  network through Docker's NAT, unbrokered and unrecorded. The broker's proxy
  variables are still passed to containers, so tools that honour them keep
  using the broker.

dockerd itself pulls images with the same proxy place, so image pulls in
`open` Spaces go through the broker too, under the same egress policy as any
other request.

The proxy settings carry the launch's proxy credential, which the boot section
writes on every launch. A Task that wakes from a suspended checkpoint reruns the
boot section, which restarts dockerd and rewrites the client configs with the
new launch's credential. Restarting dockerd stops the containers that were
running, and a container created before the wake keeps the proxy place
it was created with, so recreate it to pick up the new credential.

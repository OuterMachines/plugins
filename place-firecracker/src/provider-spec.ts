import { RefSchema } from "@outermachines/visor/shared/primitives"
import { Effect, Schema } from "effect"
import {
  FIRECRACKER_MINIMUM_KERNEL,
  FIRECRACKER_REQUIRED_CGROUP_CONTROLLERS,
} from "@outermachines/visor/firecracker/host-eligibility"
import { FIRECRACKER_RUNTIME_PACK_ID } from "#firecracker/runtime-pack"
import { strictBoundaryDecodeOptions } from "@outermachines/visor/firecracker/schema-boundary"

const FIRECRACKER_PROVIDER_SPEC_SCHEMA_VERSION =
  "outer.firecracker-provider-spec.v1" as const

const FirecrackerBrokerHandleSchema = Schema.Literals([
  "kvm_device",
  "jailer",
  "cgroup",
  "network_namespace",
  "api_socket",
  "tap_device",
  "block_device",
])

const FirecrackerKvmHostOnlySurfaceSchema = Schema.Struct({
  surface: RefSchema,
  reason: RefSchema,
  verifiedOnMacOs: Schema.Literal("fixture_only"),
})

export const FirecrackerProviderSpecSchema = Schema.Struct({
  schemaVersion: Schema.Literal(FIRECRACKER_PROVIDER_SPEC_SCHEMA_VERSION),
  providerId: Schema.Literal("place-firecracker"),
  hostPlatform: Schema.Literal("linux_kvm"),
  architectures: Schema.Tuple([
    Schema.Literal("aarch64"),
    Schema.Literal("x86_64"),
  ]),
  eligibility: Schema.Struct({
    platform: Schema.Literal("linux"),
    kvm: Schema.Literal("device_readable_and_writable"),
    cgroup: Schema.Literal("v2_unified"),
    cgroupControllers: Schema.Array(RefSchema).check(Schema.isMinLength(3)),
    minimumKernel: Schema.Struct({
      major: Schema.Literal(FIRECRACKER_MINIMUM_KERNEL.major),
      minor: Schema.Literal(FIRECRACKER_MINIMUM_KERNEL.minor),
    }),
    runtimePackId: Schema.Literal(FIRECRACKER_RUNTIME_PACK_ID),
    exactValidatedPackRequired: Schema.Literal(true),
    liveProbeRequired: Schema.Literal(true),
  }),
  brokerAuthority: Schema.Struct({
    holder: Schema.Literal("gateway_broker"),
    handles: Schema.Array(FirecrackerBrokerHandleSchema).check(
      Schema.isMinLength(7),
    ),
    pluginCustody: Schema.Literal("none"),
    handlesReturnedToPlugin: Schema.Literal(false),
  }),
  privilegeDrop: Schema.Struct({
    jailer: Schema.Literal(true),
    perCellUnprivilegedUid: Schema.Literal(true),
    gatewayRunsAsRoot: Schema.Literal(false),
    firecrackerRuntime: Schema.Literal("vanilla_pinned"),
    processLaunch: Schema.Literal("argv"),
  }),
  cellSlice: Schema.Struct({
    topology: Schema.Literal("vm_cgroup"),
    fence: Schema.Literal("cgroup.kill_whole_slice"),
    ceilings: Schema.Literal("cpu.max_memory.max_pids.max"),
  }),
  lifecycle: Schema.Struct({
    declarative: Schema.Literal(true),
    operations: Schema.Tuple([
      Schema.Literal("allocate_cell"),
      Schema.Literal("start_cell"),
      Schema.Literal("fence_cell"),
      Schema.Literal("release_cell"),
    ]),
  }),
  egress: Schema.Struct({
    layers: Schema.Tuple([
      Schema.Literal("netns_nftables"),
      Schema.Literal("broker_tcp_proxy"),
    ]),
    shipping: Schema.Literal("both_layers_or_none"),
    quic443: Schema.Literal("blocked"),
    policyFoldedAtAdmission: Schema.Literal(true),
    tighteningTerminatesEstablishedFlows: Schema.Literal(true),
  }),
  execServer: Schema.Struct({
    transport: Schema.Literal("vsock"),
    fencing: Schema.Literal("vsock_admit_lease_epoch"),
    staleEpochRejectedAtExecServer: Schema.Literal(true),
    epochEchoedInResponses: Schema.Literal(true),
  }),
  concurrency: Schema.Struct({
    overcommit: Schema.Literal(false),
    nestedIsolation: Schema.Literal(false),
    privateDiskPerPlace: Schema.Literal(true),
  }),
  kvmHostOnly: Schema.Array(FirecrackerKvmHostOnlySurfaceSchema).check(
    Schema.isMinLength(1),
  ),
})

export type FirecrackerProviderSpec = Schema.Schema.Type<
  typeof FirecrackerProviderSpecSchema
>

export const FIRECRACKER_PROVIDER_SPEC: FirecrackerProviderSpec = {
  schemaVersion: FIRECRACKER_PROVIDER_SPEC_SCHEMA_VERSION,
  providerId: "place-firecracker",
  hostPlatform: "linux_kvm",
  architectures: ["aarch64", "x86_64"],
  eligibility: {
    platform: "linux",
    kvm: "device_readable_and_writable",
    cgroup: "v2_unified",
    cgroupControllers: FIRECRACKER_REQUIRED_CGROUP_CONTROLLERS,
    minimumKernel: FIRECRACKER_MINIMUM_KERNEL,
    runtimePackId: FIRECRACKER_RUNTIME_PACK_ID,
    exactValidatedPackRequired: true,
    liveProbeRequired: true,
  },
  brokerAuthority: {
    holder: "gateway_broker",
    handles: [
      "kvm_device",
      "jailer",
      "cgroup",
      "network_namespace",
      "api_socket",
      "tap_device",
      "block_device",
    ],
    pluginCustody: "none",
    handlesReturnedToPlugin: false,
  },
  privilegeDrop: {
    jailer: true,
    perCellUnprivilegedUid: true,
    gatewayRunsAsRoot: false,
    firecrackerRuntime: "vanilla_pinned",
    processLaunch: "argv",
  },
  cellSlice: {
    topology: "vm_cgroup",
    fence: "cgroup.kill_whole_slice",
    ceilings: "cpu.max_memory.max_pids.max",
  },
  lifecycle: {
    declarative: true,
    operations: ["allocate_cell", "start_cell", "fence_cell", "release_cell"],
  },
  egress: {
    layers: ["netns_nftables", "broker_tcp_proxy"],
    shipping: "both_layers_or_none",
    quic443: "blocked",
    policyFoldedAtAdmission: true,
    tighteningTerminatesEstablishedFlows: true,
  },
  execServer: {
    transport: "vsock",
    fencing: "vsock_admit_lease_epoch",
    staleEpochRejectedAtExecServer: true,
    epochEchoedInResponses: true,
  },
  concurrency: {
    overcommit: false,
    nestedIsolation: false,
    privateDiskPerPlace: true,
  },
  kvmHostOnly: [
    {
      surface: "linux_host_facts_live",
      reason:
        "Reads /dev/kvm access, cgroup.controllers, and osrelease from a real Linux host.",
      verifiedOnMacOs: "fixture_only",
    },
    {
      surface: "jailer_spawn_and_privilege_drop",
      reason:
        "Jailer chroot, uid/gid drop, and pid namespace require Linux and KVM.",
      verifiedOnMacOs: "fixture_only",
    },
    {
      surface: "cgroup_kill_and_drain",
      reason:
        "cgroup.kill and cgroup.events populated transitions require a Linux cgroup v2 host.",
      verifiedOnMacOs: "fixture_only",
    },
    {
      surface: "netns_nftables_and_tcp_proxy",
      reason:
        "The two egress layers are programmed against real network namespaces and nftables.",
      verifiedOnMacOs: "fixture_only",
    },
    {
      surface: "aarch64_capability_case",
      reason:
        "Acceptance closes on the owner's nested-virtualization Linux/KVM aarch64 setup.",
      verifiedOnMacOs: "fixture_only",
    },
    {
      surface: "x86_64_capability_case",
      reason: "Activates when hosted x86_64 KVM hardware exists.",
      verifiedOnMacOs: "fixture_only",
    },
  ],
}

type FirecrackerProviderSpecBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

export const decodeFirecrackerProviderSpec = (
  boundaryValue: FirecrackerProviderSpecBoundaryValue,
) =>
  Schema.decodeUnknownEffect(
    FirecrackerProviderSpecSchema,
    strictBoundaryDecodeOptions,
  )(boundaryValue)

export const firecrackerProviderSpec: Effect.Effect<FirecrackerProviderSpec> =
  decodeFirecrackerProviderSpec(FIRECRACKER_PROVIDER_SPEC).pipe(Effect.orDie)

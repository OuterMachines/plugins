import { networkInterfaces } from "node:os"
import type { ComputerAddressRouteKind } from "@outer/gate/contracts/computer-addresses"

const VIRTUAL_INTERFACE =
  /^(?:bridge|vmenet|vmnet|vboxnet|docker|veth|br-|virbr)/u
const TAILSCALE_IPV6 = /^fd7a:115c:a1e0:/u
const CLOUDFLARE_WARP_IPV6 = /^2606:4700:110:/u
const WILDCARD_BINDS = new Set(["0.0.0.0", "::", "[::]"])

type OverlayNetwork = "tailnet" | "cloudflare-mesh"

export type InterfaceAddress = {
  readonly address: string
  readonly routeKind: ComputerAddressRouteKind
}

function ipv4Octets(address: string) {
  const octets = address.split(".").map(Number)
  return octets.length === 4 &&
    octets.every(
      (octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255,
    )
    ? octets
    : undefined
}

function inSecondOctetRange(
  address: string,
  first: number,
  low: number,
  high: number,
) {
  const octets = ipv4Octets(address)
  return (
    octets !== undefined &&
    octets[0] === first &&
    octets[1] !== undefined &&
    octets[1] >= low &&
    octets[1] <= high
  )
}

function isTailnetAddress(address: string) {
  return inSecondOctetRange(address, 100, 64, 127)
}

function isCloudflareMeshAddress(address: string) {
  return inSecondOctetRange(address, 100, 96, 111)
}

function isPrivateLanAddress(address: string) {
  const octets = ipv4Octets(address)
  if (octets === undefined) return false
  const [first, second] = octets
  return (
    first === 10 ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  )
}

function overlayNetwork(
  name: string,
  addresses: ReadonlyArray<{ readonly address: string }>,
): OverlayNetwork | undefined {
  const named = name.toLowerCase()
  const hosts = addresses.map((entry) => entry.address.toLowerCase())
  if (
    named.startsWith("tailscale") ||
    hosts.some((host) => TAILSCALE_IPV6.test(host))
  )
    return "tailnet"
  if (
    named.startsWith("cloudflarewarp") ||
    hosts.some((host) => CLOUDFLARE_WARP_IPV6.test(host))
  )
    return "cloudflare-mesh"
  return undefined
}

function routeKindOf(
  address: string,
  overlay: OverlayNetwork | undefined,
): ComputerAddressRouteKind | undefined {
  if (overlay === "cloudflare-mesh")
    return isCloudflareMeshAddress(address) ? "cloudflare-mesh" : undefined
  if (overlay === "tailnet") return "tailnet"
  if (isTailnetAddress(address)) return "private-network"
  return isPrivateLanAddress(address) ? "local" : undefined
}

export function interfaceAddresses(): ReadonlyArray<InterfaceAddress> {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) => {
    if (VIRTUAL_INTERFACE.test(name) || entries === undefined) return []
    const overlay = overlayNetwork(name, entries)
    return entries.flatMap((entry) => {
      if (entry.family !== "IPv4" || entry.internal) return []
      const routeKind = routeKindOf(entry.address, overlay)
      return routeKind === undefined
        ? []
        : [{ address: entry.address, routeKind }]
    })
  })
}

export function isLoopbackHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "")
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    ipv4Octets(host)?.[0] === 127
  )
}

export function isWildcardHost(hostname: string) {
  return WILDCARD_BINDS.has(hostname.trim().toLowerCase())
}

const ROUTE_LABELS = {
  tailnet: "Tailscale",
  "cloudflare-mesh": "Cloudflare Mesh",
  "private-network": "Private network",
  local: "Local network",
  public: "Internet",
} satisfies Record<ComputerAddressRouteKind, string>

export function addressLabel(address: InterfaceAddress) {
  return `${ROUTE_LABELS[address.routeKind]} ${address.address}`
}

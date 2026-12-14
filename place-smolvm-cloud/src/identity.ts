import {
  declarePlaceFolders,
  type PlaceDeclaration,
} from "@outer/gate/contracts/place"
import type { PlaceSizeRange } from "@outer/gate/contracts/place-requirements"
import { placeError } from "@outer/services/place"

export const SMOLVM_CLOUD_PLUGIN_ID = "place-smolvm-cloud"
export const SMOLVM_CLOUD_PROVIDER_ID = "place-smolvm-cloud"
const SMOLVM_CLOUD_PLACE_ID = "smolvm-cloud"
export const SMOLVM_CLOUD_PROFILE_ID = "smolvm-cloud:vm-confined:v1"
export const SMOLVM_CLOUD_ACCOUNT_KIND = "smolvm-cloud-api-key"
export const SMOLVM_CLOUD_ACCOUNTS_PROVIDER_ID = "smolvm-cloud-accounts"
export const SMOLVM_CLOUD_FINGERPRINT =
  "sha256:948d662f070bb5bc993a460d207edcd9f208d0b3a3343ae9f1638d0433214c38"
export const SMOLVM_CLOUD_DEFAULT_BASE_URL = "https://api.smolmachines.com"
export const SMOLVM_CLOUD_BASE_URL_ENV = "SMOLVM_CLOUD_API_URL"
export const SMOLVM_CLOUD_IMAGE_ENV = "SMOLVM_CLOUD_IMAGE"
export const SMOLVM_CLOUD_ALLOW_HOSTS_ENV = "SMOLVM_CLOUD_ALLOW_HOSTS"
export const SMOLVM_CLOUD_DEFAULT_IMAGE = "ubuntu:24.04"
export const SMOLVM_CLOUD_GUEST_EXEC_PORT = 7432
export const SMOLVM_CLOUD_GUEST_EXEC_SERVER_RELATIVE =
  "usr/sbin/outer-exec-server"
export const SMOLVM_CLOUD_GUEST_EXEC_SERVER_PATH = "/usr/sbin/outer-exec-server"
export const SMOLVM_CLOUD_DEFAULT_RESOURCES = {
  cpus: 2,
  memoryMb: 2048,
  diskGb: 16,
} as const
export const SMOLVM_CLOUD_PLACE_SIZES: PlaceSizeRange = {
  cpuCount: { minimum: 1, maximum: 16 },
  memoryBytes: {
    minimum: 1_073_741_824,
    maximum: 68_719_476_736,
  },
}
export const SMOLVM_CLOUD_IMAGE_PULL_HOSTS: ReadonlyArray<string> = [
  "index.docker.io",
  "auth.docker.io",
  "registry-1.docker.io",
  "production.cloudflare.docker.com",
  "ghcr.io",
]

export const hostArchitecture = (): "arm64" | "x64" =>
  process.arch === "arm64" ? "arm64" : "x64"

export const smolMachineArch = (
  architecture: "arm64" | "x64",
): "arm64" | "amd64" => (architecture === "arm64" ? "arm64" : "amd64")

export const smolvmCloudPlaceDeclaration = (
  architecture: "arm64" | "x64",
): PlaceDeclaration => ({
  placeId: SMOLVM_CLOUD_PLACE_ID,
  displayName: "Smol Machines Cloud",
  unbound: false,
  power: "suspend",
  target: architecture === "arm64" ? "linux-arm64-glibc" : "linux-x64-glibc",
  sharesInstance: false,
  warmMinutes: 10,
  cannot: [],
  folders: declarePlaceFolders({
    supports: ["copied_in"],
    starting: "copied_in",
  }),
  defaultPermission: "full_access",
})

export const unavailable = (message: string, cause?: unknown) =>
  placeError({ code: "provider_unavailable", message, cause })

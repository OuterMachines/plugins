import {
  declarePlaceFolders,
  type PlaceDeclaration,
} from "@outer/gate/contracts/place"
import { placeError } from "@outer/services/place"

export const providerId = "place-smolvm"
export const profileId = "smolvm:vm-confined:v1"
export const fingerprint =
  "sha256:92ac3131610bfbbb30858c73fbddc4e3b85e925cad570ab67ba9c9f3cf1490cf"
export const unavailable = (message: string, cause?: unknown) =>
  placeError({ code: "provider_unavailable", message, cause })
export const declaration = (
  architecture: "arm64" | "x64",
): PlaceDeclaration => ({
  placeId: "smolvm",
  displayName: "SmolVM",
  unbound: false,
  power: "none",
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

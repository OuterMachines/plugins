import { Effect } from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

export function folderName(workspaceId: string) {
  return Crypto.Crypto.use((crypto) =>
    crypto.digest("SHA-256", new TextEncoder().encode(workspaceId)),
  ).pipe(Effect.map(Hex.encode))
}

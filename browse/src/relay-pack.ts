import relayProvision from "#browse-packs/browse-relay.json"
import { validateRuntimePackProvision } from "@outer/services/runtime-executable"
import { Effect } from "effect"

export const BROWSE_PLUGIN_ID = "browse"
export const BROWSE_SERVER_ID = "browse"
export const RELAY_PACK_ID = "browse.relay"
export const RELAY_ENTRYPOINT = "browse"

export const relayPackProvision = Effect.runSync(
  validateRuntimePackProvision(relayProvision),
)

export const relayRuntimePack = {
  packId: RELAY_PACK_ID,
  versionRange: `^${relayPackProvision.version}`,
  entrypoint: RELAY_ENTRYPOINT,
}

import { declarePlaceFolders } from "@outer/gate/contracts/place"
import type { HostPlacesDeclaration } from "@outer/services/place"
import { SANDBOX_PROVIDER_ID } from "#just-bash/config"

export const justBashHostPlaces: HostPlacesDeclaration = {
  providerId: SANDBOX_PROVIDER_ID,
  sandboxLaunch: "linux",
  readOnlyProcesses: false,
  places: [
    {
      declaration: {
        placeId: "just-bash",
        displayName: "just-bash",
        unbound: true,
        power: "none",
        sharesInstance: false,
        cannot: [
          {
            feature: "binaries",
            sentence:
              "The virtual sandbox has only just-bash's built-in commands, not programs installed on a machine.",
          },
          {
            feature: "harness",
            sentence:
              "The virtual sandbox has no operating system, so it cannot run an agent's harness.",
          },
        ],
        folders: declarePlaceFolders({
          supports: ["on_disk"],
          starting: "on_disk",
        }),
        defaultPermission: "approve_for_me",
      },
      process: "sandbox",
      offeredWhen: "sandbox_available",
    },
  ],
}

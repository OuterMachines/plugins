import { declarePlaceFolders } from "@outer/gate/contracts/place"
import type { HostPlace, HostPlacesDeclaration } from "@outer/services/place"

export const LOCAL_COMPUTER_PROVIDER_ID = "local-computer" as const

const onDisk = declarePlaceFolders({
  supports: ["on_disk"],
  starting: "on_disk",
})

const noOwnDesktop = {
  needs: "desktop_running",
  sentence:
    "No desktop is running for this Linux computer's account, so Local Computer here has no screen for computer use. A Space's Linux VM has a desktop of its own.",
} as const

export const localComputerPlaces: ReadonlyArray<HostPlace> = [
  {
    declaration: {
      placeId: "local-computer",
      displayName: "Local Computer",
      unbound: false,
      power: "none",
      sharesInstance: true,
      cannot: [],
      folders: onDisk,
      warmMinutes: 30,
      defaultPermission: "approve_for_me",
      commandSandbox: "workspace_write",
    },
    process: "login_shell",
    whenLoginShellRefused: "sandbox_only",
    screen: noOwnDesktop,
  },
  {
    declaration: {
      placeId: "local-computer-unsafe",
      displayName: "Local Computer, unsafe",
      unbound: false,
      power: "none",
      sharesInstance: true,
      cannot: [],
      folders: onDisk,
      warmMinutes: 30,
      defaultPermission: "full_access",
      startsDetached: true,
    },
    process: "login_shell",
    whenLoginShellRefused: "sandbox_only",
    screen: noOwnDesktop,
  },
  {
    declaration: {
      placeId: "local-computer-sandboxed",
      displayName: "Local Computer, sandboxed",
      unbound: false,
      power: "none",
      sharesInstance: true,
      cannot: [
        {
          feature: "screen",
          sentence:
            "The sandbox has no screen: it closes the services apps start through, so it offers no computer use.",
        },
      ],
      folders: onDisk,
      warmMinutes: 30,
      defaultPermission: "approve_for_me",
      defaultWebAccess: { enabled: false },
    },
    process: "sandbox",
    offeredWhen: "sandbox_available",
  },
  {
    declaration: {
      placeId: "local-computer-model-only",
      displayName: "Local Computer, model only",
      unbound: true,
      power: "none",
      sharesInstance: true,
      cannot: [
        {
          feature: "commands",
          sentence:
            "The model-only place runs no command: a Task there only talks to its model.",
        },
        {
          feature: "program",
          sentence: "The model-only place runs no program.",
        },
        {
          feature: "task_folders",
          sentence:
            "The model-only place makes no Task folder and shows no Folder.",
        },
        {
          feature: "tools",
          sentence:
            "The model-only place offers no tools but the Gateway's read-only checks, so only a Task with none, or with only those, runs there.",
        },
      ],
      folders: onDisk,
      warmMinutes: 30,
    },
    process: "login_shell",
    whenLoginShellRefused: "sandbox_only",
  },
]

export const localComputerHostPlaces: HostPlacesDeclaration = {
  providerId: LOCAL_COMPUTER_PROVIDER_ID,
  sandboxLaunch: "every_platform",
  readOnlyProcesses: true,
  places: localComputerPlaces,
}

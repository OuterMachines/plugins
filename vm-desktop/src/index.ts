import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import {
  VM_DESKTOP_DISPLAY,
  VM_DESKTOP_PLUGIN_ID,
  VM_DESKTOP_SERVER_ID,
} from "#vm-desktop/guest"
import { vmDesktopSetup } from "#vm-desktop/vm-setup"

const vmDesktopServer = { entry: "src/vm-mcp-server.ts" } as const

const VM_DESKTOP_PROMPT = [
  "## The Linux VM's desktop",
  "",
  `Virtual desktop on ${VM_DESKTOP_DISPLAY} boots with Chrome, dock, and window manager—never start another display. Shell leaves DISPLAY unset, so pass \`DISPLAY=${VM_DESKTOP_DISPLAY}\` (\`google-chrome\` uses it automatically). Record video via \`record-screen start "$TMPDIR/<name>.mp4"\` then \`record-screen stop\` to finalize the MP4. Never SIGKILL the recorder.`,
  "Drive this screen with `cua-driver`. Reuse the active Chrome window across takes. Foreground actions restore the previous window, so choosing by title alone can hide the scroll.",
].join("\n")

const VM_DESKTOP_ELSEWHERE_PROMPT = `Linux VM desktop (${VM_DESKTOP_DISPLAY}, Chrome, record-screen) runs inside Linux VM places.`

export default definePlugin({
  id: VM_DESKTOP_PLUGIN_ID,
  name: "VM Desktop",
  displayName: "VM Desktop",
  description:
    "Gives a Space's Linux VM a desktop on a virtual screen, with Chrome, a terminal and a file manager, in the Space's accent color and with its avatar.",
  tags: ["desktop", "vm"],
  image: "./assets/icon.svg",
  enabledByDefault: false,
  promptSections: {
    desktop: {
      content: VM_DESKTOP_PROMPT,
      place: {
        targets: [
          "linux-arm64-glibc",
          "linux-x64-glibc",
          "linux-arm64-musl",
          "linux-x64-musl",
        ],
        confinement: ["vm_confined"],
        needs: ["screen"],
      },
      elsewhere: VM_DESKTOP_ELSEWHERE_PROMPT,
    },
  },
  providers: [
    Provider.make({
      id: "vm-desktop",
      displayName: "VM Desktop",
      description:
        "Dresses the desktop of the Space's Linux VM for each Task, in the Space's accent color and with its avatar.",
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: VM_DESKTOP_SERVER_ID,
          name: "VM Desktop",
          transport: "stdio",
          targets: {
            "linux-arm64-glibc": vmDesktopServer,
            "linux-x64-glibc": vmDesktopServer,
          },
          tools: [],
          needs: ["screen"],
          screenLook: true,
          runsIn: "space-vms",
        },
      ],
    }),
  ],
  vmSetup: vmDesktopSetup,
})

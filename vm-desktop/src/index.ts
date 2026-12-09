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
  `A Task running in this Space's Linux VM has a desktop. From the moment the VM starts, a virtual screen is up on display ${VM_DESKTOP_DISPLAY} with a window manager, a dock and Google Chrome. Use it for anything a person should see, such as a window to show or a screen recording, and never start another display. A Task's shell in the VM does not set DISPLAY, so run desktop programs with DISPLAY=${VM_DESKTOP_DISPLAY}; google-chrome opens its window there by itself. To record the screen, run \`record-screen start "$TMPDIR/<name>.mp4"\` before acting and \`record-screen stop\` when finished; \`record-screen stop\` signals ffmpeg, waits for it to exit and finalize the MP4, and verifies the file (never SIGKILL a recorder mid-write). cua-driver's tools act on the screen of the computer a Task runs on: in the VM they see and drive this desktop. A Task on another computer cannot see it, so give work on the VM's desktop to a child Task in the VM.`,
].join("\n")

export default definePlugin({
  id: VM_DESKTOP_PLUGIN_ID,
  name: "VM Desktop",
  displayName: "VM Desktop",
  description:
    "Gives a Space's Linux VM a desktop on a virtual screen, with Chrome, a terminal and a file manager, in the Space's accent color and with its avatar.",
  tags: ["desktop", "vm"],
  image: "./assets/icon.svg",
  enabledByDefault: false,
  promptSections: { desktop: VM_DESKTOP_PROMPT },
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

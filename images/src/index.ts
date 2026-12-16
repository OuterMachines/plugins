import { definePlugin, Provider } from "@outer/authoring/plugin"
import { IMAGES_SERVER_ID, generateImageDescriptor } from "#images/tool"
import { resizeImageDescriptor } from "#images/resize"

const imagesServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: "images",
  displayName: "Images",
  description:
    "Resizes images offline and makes or edits images with the Space's image service.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [
    Provider.make({
      id: "images",
      displayName: "Images",
      description: "Resize, make or edit an image.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: IMAGES_SERVER_ID,
          name: "Images",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": imagesServer,
            "darwin-x64": imagesServer,
            "linux-arm64-glibc": imagesServer,
            "linux-x64-glibc": imagesServer,
          },
          tools: [generateImageDescriptor, resizeImageDescriptor],
        },
      ],
    }),
  ],
})

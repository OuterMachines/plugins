import { definePlugin, Provider } from "@outer/authoring/plugin"
import { IMAGES_SERVER_ID, generateImageDescriptor } from "#images/tool"

const imagesServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: "images",
  displayName: "Images",
  description:
    "Makes and edits images with the Space's image service, for Spaces whose agent has one.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [
    Provider.make({
      id: "images",
      displayName: "Images",
      description: "Make or edit an image.",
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
          tools: [generateImageDescriptor],
        },
      ],
    }),
  ],
})

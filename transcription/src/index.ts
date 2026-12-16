import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  TRANSCRIPTION_SERVER_ID,
  transcribeAudioDescriptor,
  transcribeFileDescriptor,
} from "#transcription/tool"

const transcriptionServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: "transcription",
  displayName: "Transcription",
  description:
    "Transcribes recordings and committed audio files with the Space's selected transcription service.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [
    Provider.make({
      id: "transcription",
      displayName: "Transcription",
      description: "Transcribe an audio file to text.",
      enabledByDefault: true,
      capabilities: [
        {
          type: "managed_mcp_server",
          serverId: TRANSCRIPTION_SERVER_ID,
          name: "Transcription",
          transport: "stdio",
          runs: "gateway",
          targets: {
            "darwin-arm64": transcriptionServer,
            "darwin-x64": transcriptionServer,
            "linux-arm64-glibc": transcriptionServer,
            "linux-x64-glibc": transcriptionServer,
          },
          tools: [transcribeAudioDescriptor, transcribeFileDescriptor],
        },
      ],
    }),
  ],
})

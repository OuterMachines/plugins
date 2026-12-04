import { definePlugin, Provider } from "@outer/authoring/plugin"
import {
  TRANSCRIPTION_SERVER_ID,
  transcribeAudioDescriptor,
} from "#transcription/tool"

const transcriptionServer = { entry: "src/mcp-server.ts" } as const

export default definePlugin({
  id: "transcription",
  displayName: "Transcription",
  description:
    "Transcribes audio files with the Space's dictation service, for Spaces whose dictation has one.",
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
          tools: [transcribeAudioDescriptor],
        },
      ],
    }),
  ],
})

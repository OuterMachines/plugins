import { definePlugin } from "@outer/authoring/plugin"

export default definePlugin({
  id: "outer-api",
  name: "Outer API",
  description:
    "Prepared guidance for the public Outer API client, bound to each Attempt.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  runtimePacks: [
    {
      packId: "outer.api-client",
      versionRange: "^0.10.0",
      entrypoint: "outer",
      usage: "attempt-api-client",
    },
  ],
  providers: [],
})

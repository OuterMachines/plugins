import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"

export default definePlugin({
  id: "outer-docs",
  displayName: "Outer Docs",
  description: "Guidance for understanding and configuring Outer.",
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [
    Provider.make({
      id: "outer-docs",
      displayName: "Outer Docs",
      description: "Guidance for configuring and using Outer.",
      enabledByDefault: true,
      spaceImport: { exportName: "outerDocs" },
      capabilities: [
        { type: "skill" as const, id: "outer-docs", enabled: true },
      ],
    }),
  ],
})

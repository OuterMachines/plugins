import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"

const id = "workflows"
const displayName = "Workflows"
const description =
  "Saved workflows: Code Mode programs kept in the Space folder that build their graph when started, authored with a dry run."

export default definePlugin({
  id,
  displayName,
  description,
  enabledByDefault: true,
  image: "./assets/icon.png",
  providers: [
    Provider.make({
      id,
      displayName,
      description,
      enabledByDefault: true,
      spaceImport: { exportName: "workflowsService" },
      capabilities: [
        { type: "skill" as const, id: "workflow", enabled: true },
        { type: "skill" as const, id: "skill", enabled: true },
      ],
    }),
  ],
})

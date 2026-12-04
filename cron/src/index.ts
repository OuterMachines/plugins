import { definePlugin } from "@outer/authoring/plugin"
import { cronProvider } from "@outer/plugin-cron/provider"

export * from "@outer/plugin-cron/provider"

export default definePlugin({
  id: "cron",
  name: "Cron",
  displayName: "Cron",
  description: "Computes calendar times for Task schedule triggers.",
  tags: ["scheduler", "calendar", "cron"],
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [cronProvider],
})

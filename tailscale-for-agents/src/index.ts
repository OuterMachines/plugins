import { definePlugin } from "@outer/authoring/plugin"
import nativeHelpers from "#tailscale-agents/native-helpers" with { type: "json" }

export default definePlugin({
  id: "tailscale-for-agents",
  name: "Tailscale for Agents",
  description:
    "Connects this Space's agents to its tailnet through Outer's private destination policy and a separate ephemeral identity for each place.",
  tags: ["network", "tailscale", "agents"],
  image: "./assets/tailscale.svg",
  enabledByDefault: false,
  requiresPlugins: ["passwords"],
  privateNetwork: {
    module: "dist/connector.mjs",
    nativeHelpers: nativeHelpers.map((helper) => helper.id),
  },
  sidecars: nativeHelpers,
})

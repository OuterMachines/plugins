import { definePlugin } from "@outer/authoring/plugin"
import nativeHelpers from "#tailscale/native-helpers" with { type: "json" }

export const TAILSCALE_PLUGIN_ID = "tailscale"
export const TAILSCALE_AUTH_KEY_PATTERN = "^tskey-(?!client-)[A-Za-z0-9_-]+$"

export default definePlugin({
  id: TAILSCALE_PLUGIN_ID,
  name: "Tailscale",
  displayName: "Tailscale",
  description:
    "Makes this computer its own device on your tailnet, so your devices there reach Outer at an https address. A hosted computer is reached the same way: it joins your tailnet through the sign-in link Outer shows while you set it up, or with your auth key.",
  tags: ["network", "tailscale", "hosted"],
  image: "./assets/tailscale.svg",
  enabledByDefault: false,
  networkOption: {
    module: "dist/option.mjs",
    label: "Tailscale",
    summary:
      "Outer as its own device on your tailnet, signed in to your Tailscale account, at an https address your devices there trust.",
    onByDefault: false,
    serving: "forward",
    nativeHelpers: nativeHelpers.map((helper) => helper.id),
    managedLimit: "tailscale",
    settings: [
      {
        key: "admit",
        label: "Who may connect",
        description:
          "Only my devices admits devices signed in to the same Tailscale account as this one. Anyone my tailnet allows admits every device your tailnet's access rules let through.",
        type: "select",
        options: [
          { label: "Only my devices", value: "same-user" },
          { label: "Anyone my tailnet allows", value: "tailnet" },
        ],
        default: "same-user",
      },
      {
        key: "deviceName",
        label: "Device name",
        description:
          "This computer's name on your tailnet, the first part of its https address. Empty uses this computer's name followed by -outer.",
        type: "text",
        default: "",
      },
    ],
    actions: [{ id: "sign-out", label: "Sign out of Tailscale" }],
    hosted: {
      credential: {
        label: "Tailscale auth key",
        pattern: TAILSCALE_AUTH_KEY_PATTERN,
      },
    },
  },
  sidecars: nativeHelpers,
})

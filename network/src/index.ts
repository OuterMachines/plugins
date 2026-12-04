import { definePlugin } from "@outer/authoring/plugin"

export const NETWORK_PLUGIN_ID = "network"

export default definePlugin({
  id: NETWORK_PLUGIN_ID,
  name: "Network",
  displayName: "Network",
  description:
    "Serves Outer at every address this computer has on the networks it is on, so browsers, phones and your other computers on those networks reach it.",
  tags: ["network"],
  image: "./assets/icon.svg",
  enabledByDefault: false,
  networkOption: {
    module: "dist/option.mjs",
    label: "Network",
    summary:
      "Outer at every address this computer has: your local network, and your own Tailscale or Cloudflare WARP connection when it has one.",
    onByDefault: true,
    serving: "listen",
    settings: [
      {
        key: "port",
        label: "Port",
        description:
          "The port Outer listens on at each address. 0 uses the port Outer listens on at this computer.",
        type: "number",
        default: 0,
      },
      {
        key: "tlsPort",
        label: "Encrypted port",
        description:
          "The port Outer listens on for encrypted connections at each address. 0 lets Outer choose one for this computer, 4443 or the next free port, and keep it.",
        type: "number",
        default: 0,
      },
      {
        key: "advertise",
        label: "Addresses told to your other computers",
        description:
          "Addresses, separated by spaces, that your other computers use to reach this one instead of the addresses it has, such as a router's port forwarded to this computer's encrypted port. An https address carries this computer's certificate. Empty tells them this computer's own addresses.",
        type: "text",
        default: "",
      },
    ],
  },
})

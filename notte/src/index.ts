import { definePlugin } from "@outer/authoring/plugin"

export default definePlugin({
  id: "notte",
  name: "Notte",
  description:
    "Give agents a cloud browser in your Notte workspace to interact with websites, extract data and take screenshots. Active browsers use Notte credits.",
  tags: ["browser", "cloud", "automation"],
  image: "./assets/notte.svg",
  enabledByDefault: false,
  accounts: {
    kinds: [
      {
        id: "notte",
        family: "notte",
        label: "Notte API key",
        type: "api_key",
        site: "api.notte.cc",
        description:
          "Connect a Notte workspace. Agents in a Space using this account can access its browsers, files and saved profiles.",
        instructions:
          "Open https://console.notte.cc, select the workspace you want to use and create an API key. Paste the key here without the Bearer prefix.",
      },
    ],
  },
  remoteMcpServers: [
    {
      id: "notte",
      name: "Notte",
      url: "https://api.notte.cc/mcp",
      auth: "account",
    },
  ],
  promptSections: {
    notte: [
      "Use Notte for cloud browsing when requested. The browser runs in the selected Notte workspace and uses credits while active.",
      "Start a fresh browser with manage_browsers and use its ID only for this Task. Use browser_action to navigate and browser_observe after page changes to refresh element IDs.",
      "Stop each browser you started with manage_browsers as soon as you finish, including on failure. Leave other browsers alone. Only use or save profiles with the person's permission.",
    ].join(" "),
  },
  providers: [],
})

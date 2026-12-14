# Outer plugins

The source of [Outer](https://github.com/OuterMachines/outer)'s plugins, and the plugin marketplace Outer reads from this repository's releases. Each plugin is a folder at the root of this repository. You add plugins from the Plugins page in Outer.

## Branches and channels

Plugins follow the same channels as the app. A beta build of Outer reads the beta catalog, and a stable build reads the stable one:

| Channel | Source | Catalog |
|:--------|:-------|:--------|
| Beta | the `beta` branch | `https://github.com/OuterMachines/plugins/releases/download/plugins-beta/marketplace.json` |
| Stable | the `main` branch | `https://github.com/OuterMachines/plugins/releases/latest/download/marketplace.json` |

Each beta publication puts its plugins' source on `beta` and is a pre-release tagged `plugins-<date>-<time>` on that commit; the `plugins-beta` release always holds the newest beta catalog. Promoting to stable builds nothing: `main` moves forward to the same commit, and a new release marked latest names the same files as the beta's.

Files are named by their content and uploaded once. A release holds only the files that changed since the one before, and the catalog names every file by its full address, including files in earlier releases.

## Marketplace plugins

### Agents

| Plugin | What it does |
|:-------|:-------------|
| [Claude](claude/) | Runs Claude Code as a Space's agent. |
| [Codex](codex/) | Runs Codex as a Space's agent. |
| [Cursor](cursor/) | Runs Cursor's agent as a Space's agent. |
| [OpenCode](opencode/) | Runs OpenCode as a Space's agent. |
| [OpenCode Zen Models](opencode-zen/) | Lists OpenCode Zen's models, with their details from models.dev. |
| [Pi](pi/) | Runs Pi as a Space's agent. |

### Places

Places are the computers, VMs and apps your agents work in.

| Plugin | What it does |
|:-------|:-------------|
| [Apple Linux VM](place-apple-virtualization/) | Runs Linux VMs on Apple-silicon Macs. |
| [Apple macOS VM](place-apple-macos/) | Runs macOS VMs on Apple-silicon Macs. |
| [Firecracker](place-firecracker/) | Runs Firecracker VMs on Linux computers with KVM. |
| [exe.dev](fleet-computer-exe/) | Provisions computers on exe.dev through its API. |
| [VM Desktop](vm-desktop/) | Gives a Space's Linux VM a desktop on a virtual screen, with Chrome, a terminal and a file manager. |
| [Docker](docker/) | Installs Docker in each Space's VM and starts it on every boot. |
| [Browse](browse/) | Your own Chrome, Arc, Brave or Chromium, with your tabs and sign-ins, through Browse's extension. |
| [Cua Driver](computer-use/) | Sees and operates the apps on your Mac, or a Linux desktop, through Cua's drivers. |
| [iOS Simulator](simulator/) | Xcode's iOS simulators: open an app, read the screen, tap, type, and take screenshots and video, with no Simulator window. |
| [Rex](rex/) | Rex terminal sessions: agents open tabs and panes, read their screens and type into them while you watch. |

### Messaging

| Plugin | What it does |
|:-------|:-------------|
| [Telegram](telegram/) | Talk to a Space through a Telegram bot of its own. |
| [Discord](discord/) | Talk to a Space through a Discord bot. |
| [Slack](slack/) | Talk to a Space through a Slack app. |
| [iMessage](imessage/) | Talk to a Space over iMessage. |
| [Linq](linq/) | Text a Space from your phone through a Linq line. |

### Google Workspace

Each one works as the Google account a Space chooses, through Google's hosted MCP servers.

| Plugin | What it does |
|:-------|:-------------|
| [Google accounts](google/) | Signs in to your Google accounts with your own OAuth client and keeps the sign-ins fresh. |
| [Gmail](gmail/) | Search, read, label and draft email, and send once you approve each message. |
| [Google Calendar](calendar/) | Read and change your calendars and events. |
| [Google Drive](drive/) | Find and read your files, and make and change the ones your agents create. |
| [Google Docs](docs/) | Read and write your documents. |
| [Google Sheets](sheets/) | Read and change your spreadsheets. |
| [Google Slides](slides/) | Read and change your presentations. |
| [Google Chat](chat/) | Read your spaces and messages, and send once you approve each message. |
| [Google Tasks](tasks/) | Read and change your task lists and tasks. |
| [Google Contacts](contacts/) | Read your profile and contacts. |

### More

| Plugin | What it does |
|:-------|:-------------|
| [GitHub accounts](github/) | Adds GitHub accounts by token. |
| [Notte](notte/) | Browse websites, extract data and capture screenshots in a Notte cloud browser. |
| [TraceRoot](traceroot/) | Inspect traces, findings and evaluation runs in a TraceRoot project through its hosted MCP server. |
| [Jujutsu](jujutsu/) | Jujutsu repositories as a Space's folders. |
| [Tailscale for Agents](tailscale-for-agents/) | Connects a Space's agents to its tailnet, with a separate ephemeral identity for each place. |
| [Hex Transcription](hex/) | Transcribes dictation on your computer with Hex's local speech models, so the audio never leaves it. |
| [1Password](onepassword/) | Connects selected 1Password vaults to Outer's password broker through the 1Password CLI (`op`). |

## Built into Outer

Every Outer ships with these plugins, so they are not in the marketplace: [Anthropic Models](anthropic/), [Auto Approve](auto-approve/), [Browser](browser/), [Code Mode](code-mode/), [Coordinator](coordinator/), [Cron](cron/), [Documents](documents/), [Git](git/), [Images](images/), [just-bash](just-bash/), [Local Computer](local-computer/), [Memory](memory/), [Model prices](model-prices/), [Network](network/), [OpenAI Models](openai/), [Outer API](outer-api/), [Outer Docs](outer-docs/), [Passwords](passwords/), [Reminder](reminder/), [Search ranking](search-ranking/), [Tailscale](tailscale/), [Terminals](terminals/), [Transcription](transcription/), [Watchdog](watchdog/) and [Workflows](workflows/). [helpers](helpers/) holds code the plugins share.

## Building

The plugins build against the packages in [OuterMachines/outer](https://github.com/OuterMachines/outer). Put this repository's folders under `capabilities/plugins/` in a checkout of it, at the same channel's branch.

## VM runtime packs

The Apple Linux VM, Apple macOS VM and Firecracker plugins download their runtimes from this repository's releases: the Apple Virtualization pack, the macOS VM's setup tools, and Firecracker's files and guest disks for arm64 and x64. `provisions.json` and `firecracker.json` in each release list them.

## Licences

The plugins are Apache-2.0, like Outer. Each release carries `THIRD-PARTY-NOTICES.txt` for the open-source packages the plugins bundle, and `VM-IMAGES-NOTICE.md` for the Linux kernel, Firecracker and Ubuntu packages in the VM runtime packs, with where to get their source.

Agent programs such as Claude Code, Codex, Cursor and OpenCode are not part of Outer. Outer downloads them from their publishers onto your computer, and you use them under their publishers' terms.

## Issues

Report a problem with a plugin in [Outer's issues](https://github.com/OuterMachines/outer/issues).

# Outer plugins

The plugin marketplace for [Outer](https://github.com/OuterMachines/outer): the plugins Outer doesn't ship built in, and the VM runtime packs some of them download. Outer reads it from this repository's releases, and you add plugins from the Plugins page in Outer.

This repository holds no source. Each plugin's source is in [`capabilities/plugins`](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins) in the Outer repository.

## How Outer reads it

Plugins follow the same channels as the app. A beta build of Outer reads the beta catalog, and a stable build reads the stable one:

| Channel | Catalog |
|:--------|:--------|
| Beta | `https://github.com/OuterMachines/plugins/releases/download/plugins-beta/marketplace.json` |
| Stable | `https://github.com/OuterMachines/plugins/releases/latest/download/marketplace.json` |

Each beta publication is a pre-release tagged `plugins-<date>-<time>`, and the `plugins-beta` release always holds the newest beta catalog. Promoting to stable builds nothing: it makes a new release marked latest whose catalog names the same files as the beta's.

Files are named by their content and uploaded once. A release holds only the files that changed since the one before, and the catalog names every file by its full address, including files in earlier releases.

## Plugins

### Agents

| Plugin | What it does |
|:-------|:-------------|
| [Claude](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/claude) | Runs Claude Code as a Space's agent. |
| [Codex](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/codex) | Runs Codex as a Space's agent. |
| [Cursor](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/cursor) | Runs Cursor's agent as a Space's agent. |
| [OpenCode](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/opencode) | Runs OpenCode as a Space's agent. |
| [OpenCode Zen Models](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/opencode-zen) | Lists OpenCode Zen's models, with their details from models.dev. |
| [Pi](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/pi) | Runs Pi as a Space's agent. |

### Places

Places are the computers, VMs and apps your agents work in.

| Plugin | What it does |
|:-------|:-------------|
| [Apple Linux VM](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/place-apple-virtualization) | Runs Linux VMs on Apple-silicon Macs. |
| [Apple macOS VM](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/place-apple-macos) | Runs macOS VMs on Apple-silicon Macs. |
| [Firecracker](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/place-firecracker) | Runs Firecracker VMs on Linux computers with KVM. |
| [exe.dev](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/fleet-computer-exe) | Provisions computers on exe.dev through its API. |
| [VM Desktop](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/vm-desktop) | Gives a Space's Linux VM a desktop on a virtual screen, with Chrome, a terminal and a file manager. |
| [Docker](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/docker) | Installs Docker in each Space's VM and starts it on every boot. |
| [Browse](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/browse) | Your own Chrome, Arc, Brave or Chromium, with your tabs and sign-ins, through Browse's extension. |
| [Cua Driver](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/computer-use) | Sees and operates the apps on your Mac, or a Linux desktop, through Cua's drivers. |
| [iOS Simulator](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/simulator) | Xcode's iOS simulators: open an app, read the screen, tap, type, and take screenshots and video, with no Simulator window. |
| [Rex](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/rex) | Rex terminal sessions: agents open tabs and panes, read their screens and type into them while you watch. |

### Messaging

| Plugin | What it does |
|:-------|:-------------|
| [Telegram](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/telegram) | Talk to a Space through a Telegram bot of its own. |
| [Discord](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/discord) | Talk to a Space through a Discord bot. |
| [Slack](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/slack) | Talk to a Space through a Slack app. |
| [iMessage](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/imessage) | Talk to a Space over iMessage. |
| [Linq](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/linq) | Text a Space from your phone through a Linq line. |

### Google Workspace

Each one works as the Google account a Space chooses, through Google's hosted MCP servers.

| Plugin | What it does |
|:-------|:-------------|
| [Google accounts](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/google) | Signs in to your Google accounts with your own OAuth client and keeps the sign-ins fresh. |
| [Gmail](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/gmail) | Search, read, label and draft email, and send once you approve each message. |
| [Google Calendar](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/calendar) | Read and change your calendars and events. |
| [Google Drive](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/drive) | Find and read your files, and make and change the ones your agents create. |
| [Google Docs](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/docs) | Read and write your documents. |
| [Google Sheets](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/sheets) | Read and change your spreadsheets. |
| [Google Slides](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/slides) | Read and change your presentations. |
| [Google Chat](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/chat) | Read your spaces and messages, and send once you approve each message. |
| [Google Tasks](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/tasks) | Read and change your task lists and tasks. |
| [Google Contacts](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/contacts) | Read your profile and contacts. |

### More

| Plugin | What it does |
|:-------|:-------------|
| [GitHub accounts](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/github) | Adds GitHub accounts by token. |
| [Jujutsu](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/jujutsu) | Jujutsu repositories as a Space's folders. |
| [Tailscale for Agents](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/tailscale-for-agents) | Connects a Space's agents to its tailnet, with a separate ephemeral identity for each place. |
| [Hex Transcription](https://github.com/OuterMachines/outer/tree/main/capabilities/plugins/hex) | Transcribes dictation on your computer with Hex's local speech models, so the audio never leaves it. |

## VM runtime packs

The Apple Linux VM, Apple macOS VM and Firecracker plugins download their runtimes from these releases: the Apple Virtualization pack, the macOS VM's setup tools, and Firecracker's files and guest disks for arm64 and x64. `provisions.json` and `firecracker.json` in each release list them.

## Licences

The plugins are Apache-2.0, like Outer. Each release carries `THIRD-PARTY-NOTICES.txt` for the open-source packages the plugins bundle, and `VM-IMAGES-NOTICE.md` for the Linux kernel, Firecracker and Ubuntu packages in the VM runtime packs, with where to get their source.

Agent programs such as Claude Code, Codex, Cursor and OpenCode are not part of Outer. Outer downloads them from their publishers onto your computer, and you use them under their publishers' terms.

## Issues

Report a problem with a plugin in [Outer's issues](https://github.com/OuterMachines/outer/issues).

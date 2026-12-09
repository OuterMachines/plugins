---
name: tailscale-for-agents
description: Configure or troubleshoot this Space's Tailscale connection for agent access to private HTTP, HTTPS, or TCP services. Use for Tailscale for Agents setup, private destination access, enrollment, or disconnect requests.
---

Read [setup](assets/setup.md) when configuring a connection and [troubleshooting](assets/troubleshooting.md) when a connection fails.

This plugin is optional and belongs to the current Space. Read its existing pin and options in the Space's `.outer/space.json` or through the supplied Outer API client. Preserve the pin's folder, version, checksum, and unrelated Space settings. Apply configuration changes through the normal Space permission flow. Discover the current API operation and input contract before invoking it; the installed Outer API skill explains that client.

The connection uses one Space vault token, explicit destinations and ports, Tailscale tags, and a hostname prefix. It has no account or personal-keychain fallback. Each active place gets its own ephemeral identity outside the agent VM. Suspending or ending its broker launch closes that identity; resuming rechecks the current configuration and enrolls a fresh identity on first private access.

Use `list_passwords` to find a suitable saved Space token. If missing, use `request_password` with `holder: "space"` and `kind: "token"`. The secure form saves the key; only its site, username, kind, and holder are needed for the reference. Never ask the user to paste the key into a chat, read it with `use_password`, or write it into options, commands, or files.

Test only the requested destinations through the place's supplied HTTP proxy. Report whether the configured service responded and any bounded refusal. Keep the current Open or Locked network setting. This plugin does not require Direct networking.

For disconnect, set `enabled` to `false` on this Space's plugin options. Active connections close as soon as the Space's rules change. Removing the pin has the same effect. Do not delete a saved credential unless the user requested it.

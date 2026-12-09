# Configure a Space

Determine the requested service hostname and port, a tag allowed by the user's tailnet policy, and a short hostname prefix. Reuse existing values when they match the request. The Passwords plugin and Tailscale for Agents must both be pinned in this Space. Enabling Tailscale for Agents requires the pin's `grants.passwords: true` because its trusted connector uses the selected vault entry for enrollment.

Ask the user to create a reusable, ephemeral, tagged auth key in their Tailscale admin console. The connector also forces ephemeral node state and blocks incoming connections. An OAuth client secret is not an auth key for this version.

Use a distinct vault username for this connection, for example `tailscale-agents-work`. Reuse an existing entry only when its holder is `space`, its kind is `token`, and its site and username match the intended tailnet. Otherwise call:

```json
{"site":"tailscale.com","username":"tailscale-agents-work","kind":"token","holder":"space"}
```

Wait for the secure request to be answered. The result contains metadata, never the key. A keychain answer is not accepted for this request.

Set the existing plugin pin's `options` to the intended values, for example:

```json
{
  "enabled": true,
  "credential": {
    "holder": "space",
    "site": "tailscale.com",
    "username": "tailscale-agents-work"
  },
  "tags": ["tag:outer-agent"],
  "hostnamePrefix": "outer-work",
  "allowedDestinations": [
    {"host":"git.work.ts.net","ports":[443]},
    {"host":"database.work.ts.net","ports":[5432]}
  ]
}
```

One connection may be enabled per Space. Exact hostnames are preferable; `*.work.ts.net` permits subdomains only. Every allowed destination needs explicit ports. Private DNS runs inside the selected connection. Resolved addresses must belong to its peers or advertised subnet routes. A failed connection never falls back to the host network or another Space's tailnet.

Use `curl --connect-timeout 10 --max-time 20 https://git.work.ts.net/` to test a requested HTTPS service. `curl` honors the supplied `HTTPS_PROXY`. For a TCP client, use its HTTP CONNECT proxy support with the supplied proxy URL; some clients need explicit proxy configuration. Preserve proxy credentials without printing them.

Tailscale policy must also allow the selected tag to reach the service. Do not broaden the Space's destinations or the user's tailnet rules solely to make a test pass.

Changing a credential reference or any connection option replaces the active connector. To rotate a key under the same saved username, disconnect first, save the replacement securely, then reconnect. UDP, incoming services, exit nodes, and transparent networking for every application are outside this version.

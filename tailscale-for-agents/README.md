# Tailscale for Agents

This optional plugin connects isolated agent workers to one tailnet selected by their Space. It is independent of the host Tailscale plugin. Configure its Space pin using the [bundled setup skill](skills/tailscale-for-agents/SKILL.md). The ordinary Space plugin permission flow grants access to a selected Space vault token; enrollment never uses an account or personal-keychain fallback.

Outer checks the Space's destination and port rules before the connector opens a connection. The native helper runs outside the worker, uses an ephemeral Tailscale identity with in-memory state, and dials directly through Tailscale's TCP netstack. It does not use the host-network fallback in `tsnet.Server.Dial`. Private DNS answers must belong to a peer or an advertised subnet route. Tailscale's network policy also applies.

HTTP, HTTPS, and TCP through HTTP CONNECT are supported. HTTPS through CONNECT retains service certificate authentication. Clients use the worker's existing proxy place; TCP clients may need explicit HTTP CONNECT configuration. Open and Locked keep their existing public-network policy. UDP, incoming services, exit nodes, and transparent networking are outside this version. An owner's ambient login-shell environment is not an isolated agent worker and does not receive this proxy projection.

Each broker launch owns its connector scope. Forked workers have distinct identities; a resumed launch enrolls a fresh identity. Changes to the Space pin, permissions, or options close active streams and replace the connector. Disable the connection before rotating a token under the same saved username. Connection identity and lifecycle are recorded in the Task's Journal, and vault enrollment is recorded as `password.used` with purpose `enroll`.

## Build

Plugin preparation builds the helper for macOS and Linux on arm64 and x64. Development builds require Go; the build script selects Go 1.27.3 and pins Tailscale 1.104.5 in `native/go.mod` and `native/go.sum`. The generated `src/native-helpers.json` binds each helper's target and payload hash into the portable plugin manifest. Helper bytes live separately under `native-helpers/`; the Gateway release includes only the matching host target and verifies its hash, executable architecture, and inventory before launch. Shipped releases require no Go installation.

From the repository root:

```sh
bun --conditions=development packages/authoring/scripts/prepare-plugin.ts capabilities/plugins/tailscale-for-agents
```

## Deterministic acceptance

The tests use the real Pi harness, Passwords tool, Space vault, plugin artifacts, broker, and an isolated local worker with a verified execution boundary. The scripted model server supplies model discovery and responses. `@outer/scripted-tailnet-server` replaces only the external helper boundary, speaking the same enrollment, status, DNS, and TCP-upgrade interfaces as the native helper. Local HTTP and TLS services are the final destinations.

Prepare `local-computer`, `pi`, `passwords`, and `tailscale-for-agents` with the command above before running Distro's scenarios. Each test is independently selectable with Vitest's `-t` flag. A failed scenario reports its retained root and a bounded `acceptance-report.json` containing checkpoints and artifact identities.

```sh
bun run --cwd capabilities/plugins/tailscale-for-agents test
bun run --cwd packages/scripted-model-server test -- src/scripted-model-server.test.ts
bun run --cwd packages/distro test -- src/private-network/private-network-agent.test.ts src/private-network/private-network-lifecycle.test.ts
```

Run native tests from this plugin's `native` directory with `CGO_ENABLED=0 go test ./...`.

Acceptance covers secure Space-only key requests, confidential enrollment, real agent HTTP/TCP access, HTTPS certificate verification, both network postures, denied ports and tailnet ACLs, private DNS failures, expired enrollment, active tunnel revocation, reconnect, and Space/worker separation. No live model, real Tailscale account, or real tailnet is required. Public Tailscale connectivity is outside this deterministic acceptance boundary.

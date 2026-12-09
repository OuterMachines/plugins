# Diagnose a private connection

Check the current Space, plugin pin, `grants.passwords`, and `options.enabled` first. Account-level installation does not supply a Space connection. Do not copy another Space's credential reference as a substitute.

An enrollment refusal can mean the Space token is missing, the saved entry is a password instead of a token, the auth key expired or was revoked, the requested tags are not granted, or the node awaits approval. List credential metadata without reading the key. Use the secure request form for a replacement. Ask the user to inspect pending approval in Tailscale when appropriate.

A destination refusal can mean the hostname or port is absent from `allowedDestinations`, private DNS returned no addresses, DNS returned addresses outside the selected tailnet's routes, or Tailscale policy denied the connection. Compare the requested service against the configured entry before changing anything. A public DNS answer is not proof that a private connection works.

If transport stops, inspect whether the Space connection was disabled, removed, changed, or lost enrollment. Existing streams close on these changes. Resume or retry using a new bounded request after fixing the actual cause; never bypass the proxy or switch the Space to Direct networking.

For HTTPS certificate failures, repair the private service's certificate or provide trust through its normal managed mechanism. Do not disable certificate verification to make a connectivity check succeed.

State the observed response or refusal and the remaining action. Scripted acceptance validates Outer's integration locally; it does not prove live public Tailscale connectivity.

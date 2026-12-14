# Account files

The person's account files are read where they are, in the account folder named
when the Task starts. To change one, edit the file of the same name under
`.outer/account/` on the Task's branch of its Space folder with `tools.files.task`
and merge it; the change is asked of the person when the merge is called. Keep generated fields as read.

- `settings.json`: `defaults` is the harness, model, thinking level and speed
  for Tasks in a Space that names no default, in the same shape as a Space's
  `policies.executionDefaults.default`. `accounts` picks the signed-in account
  each harness uses. `dictation`, `notifications` and `budgets` set the
  dictation default, how requests reach the person and their daily budgets.
  `pluginFolders` names plugin folders on the person's computers, each by
  computer and path. A secret is
  named here and held in custody, never written into the file.
- `mcp.json`: the person's MCP servers in the shared `mcpServers` shape, a
  process (`command`, `args`, `env`) or a remote server (`url`, `headers`,
  `auth`). A Space turns one on with a line in its `.outer/space.json`. A
  server that needs a token runs remotely and names the token as a secret.
- `groups.json`: generated from the groups' membership records. Removing a line
  asks to leave that group; joining is only by a group's invite.

`computers.json`, `spaces.json` and `folders.json` are explained in
[Places](places.md), [Spaces](spaces.md) and
[Folders](folders.md). A file refused as invalid keeps its last valid
version in force: read the account view again after the change lands.

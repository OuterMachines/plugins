# Skills

Space-owned skills live at `.outer/skills/<name>/SKILL.md`, with optional
`references/`, `scripts/` and `assets/` in the same directory. Plugins may also
distribute `skills/<name>/SKILL.md`. An attached file-tree Folder can serve a
shared skill library. All three use the same registry and selection policy.

To use a folder or repository of skills, register it as a Folder, then add a
skill directory to its attachment in the destination Space's `.outer/space.json`:

```json
{
  "folders": [
    {
      "folderId": "the-registered-folder-id",
      "skills": { "directory": "." }
    }
  ]
}
```

Merge this into the current document, preserving other attachments. `.` means
the Folder root; use `skills` or another normalized relative directory for a
nested library. Each immediate child directory containing `SKILL.md` is a
package. The same Folder can serve several Spaces, including Spaces whose
members have read-only access. Attaching files alone does not enable skills.

Use `policies.skills.enabled` and `policies.skills.disabled` in
`.outer/space.json` to explicitly select or turn off a skill by name. A valid
Space-owned skill or an explicitly declared Folder skill is enabled by default
unless that policy or its binding turns it off.

Use `/skill <request>` to create one authoring child Task, or edit the files in
an already authorized Task. Start with:

```markdown
---
name: project-guide
description: Apply this project's conventions when changing its application.
---

Read [the conventions](references/conventions.md) for the relevant area.
```

Use a unique lowercase name matching the directory. Keep name and description
accurate; they determine when the guidance is relevant. Keep the main document
short and link detailed references for reading as needed. Include only files
the skill needs. Packages are bounded to 256 files, 1 MiB per file and 8 MiB
total; SKILL.md is limited to 256 KiB. Links are refused. A malformed local
package is diagnosed and unavailable.
Name collisions are refused, not silently overridden.

The main prompt receives metadata, not every document body. The runtime freezes
the selected package for each Attempt; reading a reference uses that admitted
package. Space-owned edits become eligible after the Space-folder change lands.
Folder skills use the exact Folder version admitted to the Task. Source
synchronization makes later versions available to new Tasks; an existing Task's
binding and an already admitted Attempt's package remain pinned. A Task scoped
away from the library Folder cannot select its skills. Detachment or revoked
access prevents new admission through that attachment. Frozen packages remain
readable as Attempt evidence. Check the Space's skill list and diagnostics after
landing. No skill grants a tool, credential, membership or API operation.

---
name: skill
description: Author or update a skill, reusable guidance for this Space. Use when a person asks to capture how to do something as a skill, or types /skill.
---

# Author a skill

Create one child Task to author or update `.outer/skills/<name>/SKILL.md` on its
own branch of this Space folder, merged when it is done, with any `references/`, `scripts/` and `assets/`
it needs.

Read existing skills and the Space's instructions first. Use a unique
lowercase name with letters, digits and hyphens. The SKILL.md frontmatter must
include `name` matching the directory and a `description` explaining when to
use the skill. Keep the main document concise and link supporting files for
reading only when needed.

Validate the frontmatter and every referenced file. Describe concrete usage
cases and check that the guidance fits them. Instructions do not grant tools,
credentials, membership or permission. Do not perform the requested skill's
future responsibilities just to author it.

The skill becomes available after the Task folder lands; later eligible
Attempts receive its metadata and a frozen package. The current Attempt keeps
its admitted skill snapshot. Check the Space's skill diagnostics after landing
before reporting it available.

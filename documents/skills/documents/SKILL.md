---
name: documents
description: Write and maintain Space Markdown docs under .outer/documents/ (index.md, status, plans). Read before creating or editing docs.
---

# The Space's documents

People open the Space's documents from the document button in the Space header.
They read them, quote from them into the Space conversation or the Documents
sidebar, and can talk directly to the Documents assistant to edit or organize
them. Use the following operations inside `program_run`.

## How to read and update documents

- Call `tools.documents.list_docs` to see the pages under `.outer/documents/`.
  Paths are relative, such as `index.md` or `plan/benchmarks.md`.
- Read before editing, e.g. `await tools.documents.read_doc({path: "index.md"})`.
  A missing page (`exists: false`) is normal in a new Space.
- Call `tools.documents.update_doc` with `oldText` and `newText` for a targeted
  edit, or `content` to create or replace the page. Each call commits directly
  to the Space folder and updates Documents live without checkout or merge.
- Use `tools.documents.delete_doc` to remove an obsolete page.
- Keep documents out of your Task's own `.outer/files/` folder. Say which
  documents you changed in your result.

## What goes where

- `index.md` is the main document: the first page people see. It is a short
  overview of what the person needs to know now, about one screen, and not a
  record of what happened: the Space's task list already shows every task.
  - **Now**: what is happening, one line each, as unchecked checkboxes.
  - **Up next**: what is planned, one line each, as unchecked checkboxes.
  - **Recently completed**: only results the person still needs to know, one
    line each, newest first, as checked checkboxes: five lines at most, with
    no date headings and nothing under a line.
  When an item in Now finishes, take it out, and add a line to Recently
  completed only if the person still needs to know the result. Take a
  completed line out after two days or when a newer one replaces it.
- Put lasting detail, such as a plan, research notes or a decision record, in a
  document of its own and link it from `index.md`.
- A document inside another sits in a folder named after it:
  `.outer/documents/plan/benchmarks.md` is inside `.outer/documents/plan.md`.
- Read a document before you change it, and keep what others wrote unless it is
  out of date. Several Tasks may write the same page; change only your part.

## Format

- The first `# heading` is the document's title. An optional first line
  `icon: ✨` (one emoji) gives the page an icon.
- Link another document of this Space by its relative path:
  `[Plan](plan.md)`, or from `plan.md` to its child: `[Benchmarks](plan/benchmarks.md)`.
- Link a document in another Space as `[Notes](space:<space-slug>/notes.md)`.
  You write only this Space's documents.
- Point at a task with `[cite:<taskId>]`, using its full id from
  `tools.tasks.create` or `tools.tasks.search`, never the short id. The page shows a chip with the task's title
  and live status.
- Point at a whole Space with `[space:<spaceId>]`, using its id: the
  `spaceRef.spaceId` of a `tools.tasks.search` result or the `spaceId` in
  `.outer/account/spaces.json`. The page shows a chip with the Space's picture
  and name that opens the Space.
- Point at a Space folder or a file inside it with `[folder:<mentionHandle>]` or
  `[folder:<mentionHandle>/<path>]` (such as `[folder:marketing/launch-kit.md]`,
  using the `mentionHandle` from `.outer/account/folders.json`). Clicking the
  chip opens the folder or previews the file directly in the app.
- Mention a person with `@` and their name, such as `@Jack`, when something
  needs their attention: the page highlights it for them and marks the
  document button.
- Use headings, checkboxes, short paragraphs, quotes and tables. Raw HTML shows
  as text.
- Show an image by saving the file under `.outer/documents/assets/` and linking
  it by its path relative to the document, like a link to another document:
  `![Otto](assets/otto.png)` from `index.md`, or `![Chart](../assets/chart.png)`
  from `plan/benchmarks.md`. It can be PNG, JPEG, GIF, WebP, AVIF or SVG, up to
  10 MB, and it shows when your work lands, like the document itself. Copy an
  image from your Task's `.outer/files/` into `assets/` before linking it; never
  link a path outside the documents folder. An image on the web can also use its
  `https://` address.

## A document is not a message

Nobody is notified when a document changes. When the person should hear
something now, such as a question or a finished result, also tell them with
`tools.tasks.sendMessage`.

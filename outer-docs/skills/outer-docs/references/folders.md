# Folders

To create, attach, detach or remove a Folder for the person, prefer drafting
it with `tools.tasks.draftConfig` (subject `folder`). The create form picks the type, any
installed provider such as a managed folder, Git or Jujutsu, its source and the
Spaces to use it in, so one form creates and attaches it. The source is a folder
on a computer, with `source` set to `folder`, `computer` and the folder's
absolute path in `folder`, or the type's fields, such as a Git repository's
remote URL and default branch. A type that takes a credential also shows a
saved connection, `connection_type` and its id in `connection`; a folder source
or a type without a credential shows neither. The file route below is for what
the forms don't cover, such as a rename or a skill library.

Read `folders.json` in the account folder named when the Task starts (through
`tools.files.task` it is `.outer/account/folders.json` in its Space folder), or
the generated account file through the API. It lists Folders the person owns or has joined. A Folder retains one
identity and may be attached to several Spaces. Its registration Space is where
its records live; it is not its only attachment.

To create one, add a new definition to `folders`. Discover the installed
Folder kinds and the chosen kind's descriptor schema first. A new line has
`displayName`, `mentionHandle`, `family`, `kindId`, `descriptorSchemaVersion`,
`descriptor`, `credentialBinding` and `boundaryRequirement`. The last two may be
null when the provider and policy permit. Do not add generated IDs, ownership,
access, revision or `spaceId` to a new line. New account definitions register in
the account Space, and replaying the same definition keeps its identity.

For the Git provider, a remote descriptor uses `remote` (an HTTPS or SSH URL)
and `defaultBranch`. A local-folder definition names `source: { computerId, path }`
and may leave out `descriptor`: the kind reads it from the folder, such as Git's
checked-out branch. Resolve `~/X/Y/Z.git` to an absolute path on that named
computer. Submit the registration there. A path is never resolved on another computer; an unavailable
source computer is a blocker. Registration binds that folder to the Folder.
The source computer captures later folder edits before Tasks and merges, and
writes accepted Folder changes back when their heads arrive. This uses the
same provider synchronization, conflict handling and branch selection as a
Space's working folder. Other computers use synchronized Folder versions;
they never read or write the source path. Detaching one Space keeps this binding
and the Folder's other attachments.
Credentials remain references to custody, never embedded in URLs or files.

A Task's files are its own branch of each Folder it changes, from its first
checkout or its first write; the Folder itself changes only when the Task
merges. Without a checkout, `tools.files.task` `read`, `list` and `search` show the
Folder as it is now with the Task's changes laid over it, or the Folder alone
with `origin` true, and say which they show and at which of the Folder's
versions. `write`, `edit` and `remove` need no checkout and copy nothing: they
change the Task's branch, held on its Gateway, which `tools.files.task`,
`tools.tasks.sendMessage` and artifacts see and commands do not. Each changed file is
based on the version of it the Task last read, so an old read cannot silently
overwrite a newer change. Such a change is never pulled: where someone else
changed the same lines the merge names the file, and the Task reads it with
`origin` true, writes it again and merges. A file the Folder ignores, such as
`.env`, is refused without a checkout.

`checkout` makes a working copy of the Task's branch, its changes with it, in
the Place it names or the one selected for this Attempt. Until then the folder its tools
start in, in every place, holds none of its files, and nothing says so again
after its first message. Where a part is checked out, reads show the working
copy and `write` changes it; `write` takes `checkout` to check out first.
Check out to run commands on files or change them with other tools, in each
place that should hold them. `checkout` takes `folders`, what to bring: Folder
names, folders inside one such as `app/products/web`, which come with the
files directly in the folders above them, or `"all"` for every Folder; `[]`
brings only `.outer/files`. `leaveOut` names folders to leave out of that.
Nothing else is copied, a place holds only what was checked out in it, and a
later checkout brings more and never removes any. A checkout into a place that
is off is refused. It also takes a new or empty `directory` that leads to the
same working copy, and `options` `{"branch": "<name>"}`, a Git branch or a
Jujutsu bookmark, to start from that line, so the merge goes back there. Anything a Task writes elsewhere in a place stays there after it ends,
and deleting it is the Task's job.

A working copy changes only when its Task changes it or pulls: another Task's
merge never reaches it, and nothing says it is behind. `merge` lands the
Task's changes when it is called and answers with the commit or why it did not
land; edits made after it need another call. It lands where the checkout
started, a named branch or the Folder, or on the Folder with `options`
`{"to": "folder"}`, and with `paths` lands only those files and leaves the
rest unmerged. `options` `{"message": "<text>"}` is the commit message, a
Jujutsu change's description; a managed folder does not keep it. The answer
says what happened in the person's folder: on Jujutsu the commit sits under
their working copy and no bookmark moves unless the checkout started from it. What has to wait, such as an approval or a Folder on a computer
that is off, lands later exactly as it was at the call, and the answer says
so. A clash changes nothing: pull, settle the clashing files and merge again.
The branch lasts until the Task settles or is canceled, and a Task with
unmerged changes does not settle: merge them, or throw them away with
`restore` to `"base"`.

`fetch` brings the Folder's latest commit, a named branch, or another Task's
branch or one of its versions into the working copy under a name the Task's
git or jj uses, changes no file, and lists what changed since the base. `pull`
fetches and then merges what changed into the working copy, in every place
that holds it, keeping the Task's own changes and combining edits to different
lines, and the base moves to what it pulled, on every kind of Folder. It is all
or nothing: a path changed on both sides is named, with what each side did,
and nothing changes until the Task pulls again with `resolve`, taking `"task"`
or `"folder"` for every path named. With commits of its own on an older
version, a pull stops after the fetch, and the Task rebases or merges onto the
fetched commit with its own git or jj; it need not pull again. CSV, TSV and
JSON Lines files merge row by row, in a pull and in a merge: they clash only
where one row changed differently on both sides, and the clash names those
rows. `pull` and `fetch` with `options` `{"branch": "<name>"}`, a branch in a
Git folder or a bookmark in a Jujutsu one, take that line instead of the
Folder's own, as `git pull <branch>` would. A managed folder has no branches or
bookmarks.

`save` makes a version of the Task's branch, such as v3, with an optional
`note`, and Outer makes one at the end of each turn that changed it;
`versions` lists them, newest first. `restore` takes a whole Folder, or the
files named, back to `"base"` or to a version, with or without a checkout, and
saves what it replaces as a version first, so it can be undone. `drop` deletes
the Task's branch of the Folders named for good, with its changes, versions
and working copies in every place, and a later write or checkout starts a
fresh one; with `options` it deletes a named branch or bookmark instead, and
the person is asked when that holds work the Folder's own line does not.
Another Task builds on a Task's branch by checking out or fetching with its
`taskId` and, if it likes, a `version`; [Create Tasks](create-task.md) says
how.

To sync a Git or Jujutsu Folder with its origin, work in the Task's working
copy, which has the Folder's remotes: `git pull --no-rebase origin <branch>`,
or `jj git fetch` then `jj new <branch>@origin @-`, fix any conflicts, then
`tools.files.task` `merge`. The Folder takes the origin's commits as they are, and
never pulls for itself. A rebase rewrites the Folder's own commits, so it lands
only with the merge option `rebased` `"true"`. To push, run
`git push origin HEAD:refs/heads/<branch>` from the working copy, then open a
pull request with GitHub's tools or `gh`; nothing pushes by itself. An
unbounded `jj op log` in a working copy stops at its start.

After registration, use the generated Folder ID. Keep its `revision` when
editing `displayName` or `mentionHandle`. Only an owned Folder is editable;
shared lines show the access granted by the owner. A source, provider, credential
or confinement change requires registering another Folder, preserving the old
Task bindings and history.

Attach it by editing the destination Space's `.outer/space.json`:

```json
{
  "folders": [
    { "folderId": "the-id-read-from-folders.json" }
  ]
}
```

Merge this field into the complete current document. Keep existing references
unless removal is intended. Removing a declared reference detaches it from that
Space and retains its data and other attachments. Folders are not inherited
from Main. Attachments made separately through the API are not implicitly
removed by an unrelated rules edit. Removing an account-file line never deletes,
revokes or detaches the Folder.

Verify the generated account line and the Folder's sharing/attachments
projection after approval. Check provider readiness before promising that a Task
can use it. A registered Folder waiting for provider finalization is not ready.

A file-tree Folder can also supply [a shared skill library](skills.md). Add
`"skills": { "directory": "." }` to its Space attachment, or name a nested
directory such as `skills`. This works with synchronized folders and repository
providers. Each Task uses the library version admitted by its Folder binding.

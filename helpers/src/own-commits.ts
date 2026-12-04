import {
  type CommitIdentity,
  OUTER_COMMIT_IDENTITY,
} from "@outer/gate/contracts/folder-commits"
import {
  type GitIdentity,
  writeCommitBody,
} from "@outer/plugin-helpers/git-commit-on-disk"
import type { SpaceFolderVersionRef } from "@outer/gate/contracts/space-folders"
import { CryptoHasher } from "bun"
import { Effect, Option, Schema } from "effect"

type CommitGit<E, R> = (
  args: ReadonlyArray<string>,
  stdin?: Uint8Array,
) => Effect.Effect<string, E, R>

type CommitBytes<E, R> = (
  args: ReadonlyArray<string>,
  stdin: Uint8Array,
) => Effect.Effect<Uint8Array, E, R>

type MadeUnder = {
  readonly committer?: CommitIdentity | undefined
  readonly author?: CommitIdentity | undefined
}

type OwnCommit = {
  readonly commit: string
  readonly parents: ReadonlyArray<string>
  readonly author: CommitIdentity
  readonly authoredAt: string
  readonly committer: CommitIdentity
  readonly subject: string
}

const READING = ["--no-replace-objects", "--no-pager"]
const FIELD = "\u001f"
const RECORD = "\u001e"
const COMMIT_FORMAT = `--format=${["%H", "%P", "%an", "%ae", "%at", "%cn", "%ce", "%s"].join("%x1f")}%x1e`
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const OUTER_REMOTES = ["refs/remotes/outer/", "refs/remotes/outer-merge/"]
const JUJUTSU_EMPTY = "JJ_EMPTY_STRING"
const COMMITS_NAMED = 5
const PUSHED_KEPT = 64

export function commitIdentityOr(
  otherwise: GitIdentity,
  made: MadeUnder,
): GitIdentity {
  return {
    GIT_AUTHOR_NAME: made.author?.name ?? otherwise.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: made.author?.email ?? otherwise.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: made.committer?.name ?? otherwise.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: made.committer?.email ?? otherwise.GIT_COMMITTER_EMAIL,
  }
}

const named = (identity: CommitIdentity) =>
  `${identity.name} <${identity.email}>`

export function madeAs(made: MadeUnder) {
  return made.committer === undefined || made.author === undefined
    ? undefined
    : `${named(made.author)}, ${named(made.committer)}`
}

const held = (name: string, email: string): CommitIdentity => ({
  name: name === JUJUTSU_EMPTY ? "" : name,
  email: email === JUJUTSU_EMPTY ? "" : email,
})

function commitsIn<E, R>(
  git: CommitGit<E, R>,
  revisions: ReadonlyArray<string>,
) {
  return git([
    ...READING,
    "log",
    "--topo-order",
    "--reverse",
    COMMIT_FORMAT,
    ...revisions,
    "--",
  ]).pipe(
    Effect.map((listed) =>
      listed
        .split(RECORD)
        .map((record) => record.replace(/^\n/u, "").split(FIELD))
        .flatMap((fields): Array<OwnCommit> => {
          const [
            commit = "",
            parents = "",
            authorName = "",
            authorEmail = "",
            authoredAt = "",
            committerName = "",
            committerEmail = "",
            subject = "",
          ] = fields
          return COMMIT_ID.test(commit)
            ? [
                {
                  commit,
                  parents: parents.split(" ").filter((id) => id !== ""),
                  author: held(authorName, authorEmail),
                  authoredAt,
                  committer: held(committerName, committerEmail),
                  subject,
                },
              ]
            : []
        }),
    ),
  )
}

export function remoteTips(listed: string) {
  return [
    ...new Set(
      listed.split("\n").flatMap((line) => {
        const [object = "", ref = ""] = line.trim().split(" ")
        return COMMIT_ID.test(object) &&
          ref.startsWith("refs/remotes/") &&
          !OUTER_REMOTES.some((remote) => ref.startsWith(remote))
          ? [object]
          : []
      }),
    ),
  ]
}

export const LIST_REMOTE_TIPS = [
  "for-each-ref",
  "--format=%(objectname) %(refname)",
  "refs/remotes",
] as const

export function pushedCommits<E, R>(input: {
  readonly git: CommitGit<E, R>
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
  readonly remotes: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    if (input.remotes.length === 0) return []
    const listed = (revisions: ReadonlyArray<string>) =>
      input
        .git(
          [...READING, "rev-list", "--parents", "--stdin"],
          new TextEncoder().encode(
            revisions.map((line) => `${line}\n`).join(""),
          ),
        )
        .pipe(
          Effect.map((output) =>
            output
              .split("\n")
              .map((line) => line.split(" "))
              .filter(([commit = ""]) => COMMIT_ID.test(commit)),
          ),
        )
    const own = [
      ...input.heads,
      ...input.excluded.map((commit) => `^${commit}`),
    ]
    const all = new Set((yield* listed(own)).map(([commit]) => commit))
    const unpushed = yield* listed([
      ...own,
      ...input.remotes.map((commit) => `^${commit}`),
    ])
    const held = new Set(unpushed.map(([commit]) => commit))
    return [
      ...new Set([
        ...input.heads,
        ...unpushed.flatMap(([, ...parents]) => parents),
      ]),
    ].filter((commit) => all.has(commit) && !held.has(commit))
  })
}

export function keptIds(commits: ReadonlyArray<string>) {
  return commits.length === 0 || commits.length > PUSHED_KEPT
    ? undefined
    : commits.join(" ")
}

const decodeKeptIds = Schema.decodeUnknownOption(
  Schema.Struct({
    pushed: Schema.optional(Schema.String),
    stray: Schema.optional(Schema.String),
  }),
)

export function sealedIds(
  details: SpaceFolderVersionRef["providerAttestation"]["details"],
) {
  const kept = Option.getOrElse(decodeKeptIds(details), () => ({
    pushed: undefined,
    stray: undefined,
  }))
  const ids = (listed: string | undefined) =>
    (listed ?? "").split(" ").filter((id) => COMMIT_ID.test(id))
  return { pushed: ids(kept.pushed), stray: ids(kept.stray) }
}

const folded = (email: string) => email.trim().toLowerCase()

export function strayCommits<E, R>(input: {
  readonly git: CommitGit<E, R>
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
  readonly committers: ReadonlyArray<CommitIdentity>
}) {
  const given = new Set(input.committers.map(({ email }) => folded(email)))
  return commitsIn(input.git, [
    ...input.heads,
    ...input.excluded.map((commit) => `^${commit}`),
  ]).pipe(
    Effect.map((own) =>
      own.filter(
        ({ committer }) =>
          committer.name.trim() === "" || !given.has(folded(committer.email)),
      ),
    ),
  )
}

export function strayCommitsMessage(input: {
  readonly stray: ReadonlyArray<OwnCommit>
  readonly committer: CommitIdentity
  readonly again: string
}) {
  const { stray } = input
  const listed = stray
    .slice(-COMMITS_NAMED)
    .map(({ commit, subject, committer }) => {
      const by =
        committer.name.trim() === "" || committer.email.trim() === ""
          ? "no committer"
          : `committed as ${named(committer)}`
      return `${commit.slice(0, 12)} "${subject}" (${by})`
    })
    .join(", ")
  const more =
    stray.length > COMMITS_NAMED
      ? ` and ${stray.length - COMMITS_NAMED} more`
      : ""
  return `${stray.length === 1 ? "A commit of yours is" : "Commits of yours are"} not committed as ${named(input.committer)}, whose commits land here: ${listed}${more}. Nothing was merged. ${input.again}`
}

const LINE_END = 0x0a

function headerEnd(body: Uint8Array) {
  for (let at = 0; at + 1 < body.length; at += 1)
    if (body[at] === LINE_END && body[at + 1] === LINE_END) return at
  return body.length
}

const reversedHex = (digit: string) =>
  String.fromCharCode("z".charCodeAt(0) - Number.parseInt(digit, 16))

function reversedBits(byte: number) {
  let reversed = 0
  for (let bit = 0; bit < 8; bit += 1)
    reversed |= ((byte >> bit) & 1) << (7 - bit)
  return reversed
}

function importedChangeId(commit: string) {
  return Buffer.from(
    [...Buffer.from(commit, "hex").subarray(4)].reverse().map(reversedBits),
  )
    .toString("hex")
    .replace(/[0-9a-f]/gu, reversedHex)
}

function rewrittenBody(input: {
  readonly commit: string
  readonly body: Uint8Array
  readonly parents: ReadonlyMap<string, string>
  readonly author: CommitIdentity | undefined
}) {
  const end = headerEnd(input.body)
  const headers = Buffer.from(input.body.subarray(0, end))
    .toString("latin1")
    .split("\n")
  const holdsChangeId = headers.some((line) => line.startsWith("change-id "))
  const kept: Array<string> = []
  let dropping = false
  for (const line of headers) {
    if (line.startsWith(" ")) {
      if (!dropping) kept.push(line)
      continue
    }
    dropping = line.startsWith("gpgsig")
    if (dropping) continue
    if (line.startsWith("parent ")) {
      const parent = line.slice("parent ".length)
      kept.push(`parent ${input.parents.get(parent) ?? parent}`)
      continue
    }
    if (line.startsWith("author ") && input.author !== undefined) {
      const stamp = line.slice(line.lastIndexOf("> ") + 2)
      kept.push(
        `author ${Buffer.from(named(input.author)).toString("latin1")} ${stamp}`,
      )
      continue
    }
    kept.push(line)
    if (line.startsWith("committer ") && !holdsChangeId)
      kept.push(`change-id ${importedChangeId(input.commit)}`)
  }
  return Buffer.concat([
    Buffer.from(kept.join("\n"), "latin1"),
    Buffer.from(input.body.subarray(end)),
  ])
}

function madeWhateverItsAuthor(input: {
  readonly commit: string
  readonly body: Uint8Array
  readonly parents: ReadonlyMap<string, string>
}) {
  return new CryptoHasher("sha1")
    .update(rewrittenBody({ ...input, author: OUTER_COMMIT_IDENTITY }))
    .digest("hex")
}

function commitBodies<E, R>(
  gitBytes: CommitBytes<E, R>,
  commits: ReadonlyArray<string>,
) {
  return gitBytes(
    ["--no-replace-objects", "cat-file", "--batch"],
    new TextEncoder().encode(commits.map((commit) => `${commit}\n`).join("")),
  ).pipe(
    Effect.map((output) => {
      const bodies = new Map<string, Uint8Array>()
      let at = 0
      while (at < output.length) {
        const end = output.indexOf(LINE_END, at)
        if (end === -1) break
        const [commit = "", kind, size = ""] = Buffer.from(
          output.subarray(at, end),
        )
          .toString("latin1")
          .split(" ")
        if (kind !== "commit") {
          at = end + 1
          continue
        }
        const from = end + 1
        const to = from + Number(size)
        bodies.set(commit, output.subarray(from, to))
        at = to + 1
      }
      return bodies
    }),
  )
}

export function authoredCommits<E, R, E2, R2>(input: {
  readonly git: CommitGit<E, R>
  readonly gitBytes: CommitBytes<E2, R2>
  readonly objects: string
  readonly heads: ReadonlyArray<string>
  readonly canonical: string
  readonly pushed: ReadonlyArray<string>
  readonly author: CommitIdentity
  readonly committers: ReadonlyArray<CommitIdentity>
}) {
  return Effect.gen(function* () {
    const same = {
      heads: input.heads,
      rewritten: new Map<string, string>(),
      fresh: new Map<string, string>(),
    }
    if (input.heads.length === 0) return same
    const own = yield* commitsIn(input.git, [
      ...input.heads,
      ...[input.canonical, ...input.pushed].map((commit) => `^${commit}`),
    ])
    const taken = new Set(
      [
        "",
        OUTER_COMMIT_IDENTITY.email,
        ...input.committers.map((c) => c.email),
      ].map(folded),
    )
    const wrong = (commit: OwnCommit) =>
      taken.has(folded(commit.author.email)) &&
      (commit.author.name !== input.author.name ||
        folded(commit.author.email) !== folded(input.author.email))
    if (own.length === 0) return same
    const beside = yield* commitsIn(input.git, [
      input.canonical,
      ...input.heads.map((commit) => `^${commit}`),
    ])
    const ownTimes = new Set(own.map(({ authoredAt }) => authoredAt))
    const maybeLanded = beside.filter(({ authoredAt }) =>
      ownTimes.has(authoredAt),
    )
    if (maybeLanded.length === 0 && !own.some(wrong)) return same
    const bodies = yield* commitBodies(
      input.gitBytes,
      [...own, ...maybeLanded].map(({ commit }) => commit),
    )
    const landed = new Map(
      maybeLanded.flatMap(({ commit }) => {
        const body = bodies.get(commit)
        return body === undefined
          ? []
          : [
              [
                madeWhateverItsAuthor({ commit, body, parents: new Map() }),
                commit,
              ] as const,
            ]
      }),
    )
    const authorship = ({ author, authoredAt }: OwnCommit) =>
      [author.name, author.email, authoredAt].join(FIELD)
    const besideAuthorships = new Set(beside.map(authorship))
    const rewritten = new Map<string, string>()
    const fresh = new Map<string, string>()
    for (const commit of own) {
      const body = bodies.get(commit.commit)
      if (body === undefined) continue
      const before = landed.get(
        madeWhateverItsAuthor({
          commit: commit.commit,
          body,
          parents: rewritten,
        }),
      )
      if (before !== undefined) {
        rewritten.set(commit.commit, before)
        continue
      }
      const attributed =
        wrong(commit) &&
        (commit.author.email === "" ||
          !besideAuthorships.has(authorship(commit)))
      if (
        !attributed &&
        !commit.parents.some((parent) => rewritten.has(parent))
      )
        continue
      const written = yield* writeCommitBody({
        objects: input.objects,
        body: rewrittenBody({
          commit: commit.commit,
          body,
          parents: rewritten,
          author: attributed ? input.author : undefined,
        }),
      })
      rewritten.set(commit.commit, written)
      fresh.set(commit.commit, written)
    }
    return {
      heads: input.heads.map((head) => rewritten.get(head) ?? head),
      rewritten,
      fresh,
    }
  })
}

export function authoredNote(input: {
  readonly rewritten: ReadonlyMap<string, string>
  readonly author: CommitIdentity
}) {
  const { rewritten } = input
  if (rewritten.size === 0) return undefined
  const ids = [...rewritten]
    .slice(-COMMITS_NAMED)
    .map(([from, to]) => `${from.slice(0, 12)} landed as ${to.slice(0, 12)}`)
    .join(", ")
  const more =
    rewritten.size > COMMITS_NAMED
      ? ` and ${rewritten.size - COMMITS_NAMED} more`
      : ""
  const one = rewritten.size === 1
  return `Jujutsu cannot commit under another author, so ${one ? "your commit" : "your commits"} got ${named(input.author)} as the author on landing, which changed ${one ? "its commit id" : "their commit ids"} and kept ${one ? "its change id" : "their change ids"}: ${ids}${more}.`
}

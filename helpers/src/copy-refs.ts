import { Effect, Schema } from "effect"
import { gitAcceptsRefName } from "@outer/plugin-helpers/task-copy-git"

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const OUTER_REFS = [
  "refs/heads/outer/",
  "refs/remotes/outer/",
  "refs/remotes/outer-merge/",
]
const REFS_CARRIED = 64

export const LIST_COPY_REFS = [
  "for-each-ref",
  "--format=%(objectname) %(refname)",
  "refs/heads",
  "refs/remotes",
] as const

type CarriedRef = { readonly commit: string; readonly ref: string }

function copyRefs(listed: string) {
  return listed.split("\n").flatMap((line): Array<CarriedRef> => {
    const [commit = "", ref = ""] = line.trim().split(" ")
    return COMMIT_ID.test(commit) &&
      (ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/")) &&
      !OUTER_REFS.some((prefix) => ref.startsWith(prefix)) &&
      gitAcceptsRefName(ref)
      ? [{ commit, ref }]
      : []
  })
}

export function refsOnOwnCommits<E, R>(input: {
  readonly git: (
    args: ReadonlyArray<string>,
    stdin: Uint8Array,
  ) => Effect.Effect<string, E, R>
  readonly listed: string
  readonly heads: ReadonlyArray<string>
  readonly excluded: ReadonlyArray<string>
}) {
  return Effect.gen(function* () {
    const refs = copyRefs(input.listed)
    if (refs.length === 0) return undefined
    const commits = (revisions: ReadonlyArray<string>) =>
      input
        .git(
          ["rev-list", "--ignore-missing", "--parents", "--stdin"],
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
    const from = [
      ...input.heads,
      ...input.excluded.map((commit) => `^${commit}`),
    ]
    const own = new Set((yield* commits(from)).map(([commit]) => commit))
    const named = refs.filter(({ commit }) => own.has(commit))
    const remotes = refs.filter(({ ref }) => ref.startsWith("refs/remotes/"))
    const unpushed =
      remotes.length === 0
        ? []
        : yield* commits([
            ...from,
            ...new Set(remotes.map(({ commit }) => `^${commit}`)),
          ])
    const held = new Set(unpushed.map(([commit]) => commit))
    const told = new Set(
      named.flatMap(({ commit, ref }) =>
        ref.startsWith("refs/remotes/") ? [commit] : [],
      ),
    )
    const pushed =
      remotes.length === 0
        ? []
        : [
            ...new Set([
              ...input.heads,
              ...unpushed.flatMap(([, ...parents]) => parents),
            ]),
          ].filter(
            (commit) =>
              own.has(commit) && !held.has(commit) && !told.has(commit),
          )
    const carried = [
      ...pushed.map((commit) => ({
        commit,
        ref: `refs/remotes/pushed/${commit.slice(0, 12)}`,
      })),
      ...named,
    ].slice(0, REFS_CARRIED)
    return carried.length === 0
      ? undefined
      : carried.map(({ commit, ref }) => `${commit} ${ref}`).join("\n")
  })
}

export const CarriedRefsSchema = Schema.Struct({
  refs: Schema.optionalKey(Schema.String),
})

export function carriedRefUpdates(refs: string | undefined) {
  return copyRefs(refs ?? "").slice(0, REFS_CARRIED)
}

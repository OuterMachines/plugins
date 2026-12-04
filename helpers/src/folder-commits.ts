import {
  type FolderCommitSettings,
  isCommitIdentity,
  remoteHost,
} from "@outer/gate/contracts/folder-commits"
import { Effect, Option } from "effect"

type FolderRemote = { readonly name: string; readonly url: string }

export function folderCommitSettings<E, R>(input: {
  readonly remotes: Effect.Effect<ReadonlyArray<FolderRemote>, E, R>
  readonly settings: ReadonlyArray<
    (key: string) => Effect.Effect<Option.Option<string>, E, R>
  >
}): Effect.Effect<FolderCommitSettings, E, R> {
  return Effect.gen(function* () {
    const remotes = yield* input.remotes
    const hosts = [
      ...remotes.filter((remote) => remote.name === "origin"),
      ...remotes.filter((remote) => remote.name !== "origin"),
    ].flatMap((remote) => remoteHost(remote.url) ?? [])
    for (const setting of input.settings) {
      const [name, email] = yield* Effect.all([
        setting("user.name"),
        setting("user.email"),
      ])
      const identity = {
        name: Option.getOrElse(name, () => "").trim(),
        email: Option.getOrElse(email, () => "").trim(),
      }
      if (isCommitIdentity(identity))
        return { hosts: [...new Set(hosts)], identity }
    }
    return { hosts: [...new Set(hosts)], identity: null }
  })
}

const REMOTE_URL_KEY = /^remote\.(.+)\.url$/u

export function configuredRemotes(listed: string): ReadonlyArray<FolderRemote> {
  return listed.split(/\r?\n/u).flatMap((line) => {
    const space = line.indexOf(" ")
    const name =
      space < 0 ? undefined : REMOTE_URL_KEY.exec(line.slice(0, space))?.[1]
    return name === undefined ? [] : [{ name, url: line.slice(space + 1) }]
  })
}

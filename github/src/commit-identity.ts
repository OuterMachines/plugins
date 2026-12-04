import type { CredentialProviderCheckResult } from "@outer/services/provider-auth"

const NO_REPLY_HOST = "users.noreply.github.com"
const NOT_IN_A_NAME = /[<>\p{Cc}]/gu
const EMAIL = /^[^<>\s\p{Cc}]+@[^<>\s\p{Cc}]+$/u

export function githubCommitIdentity(user: {
  readonly login: string
  readonly id: number
  readonly name?: string | null | undefined
  readonly email?: string | null | undefined
}): NonNullable<CredentialProviderCheckResult["commitIdentity"]> {
  const name = (user.name ?? "").replace(NOT_IN_A_NAME, "").trim()
  const email = user.email?.trim() ?? ""
  return {
    name: name.length > 0 ? name : user.login,
    email: EMAIL.test(email)
      ? email
      : `${user.id}+${user.login}@${NO_REPLY_HOST}`,
  }
}

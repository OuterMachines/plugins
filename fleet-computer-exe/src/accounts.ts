import { Provider } from "@outer/authoring/runtime"
import type { PluginAccountsDeclaration } from "@outer/gate/contracts/account-settings"
import type { PluginHostDeclarations } from "@outer/gate/contracts/plugin-host-declarations"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import {
  type CredentialProviderCheckInput,
  CredentialProviderCheckRefusal,
} from "@outer/services/provider-auth"
import { Effect } from "effect"
import { EXE_API_ORIGIN } from "#fleet-computer-exe/exe-api"

export const EXE_ACCOUNT_KIND = "exe-dev"
const EXE_ACCOUNTS_PROVIDER = "fleet-computer-exe-accounts"
const EXE_EXEC_URL = `${EXE_API_ORIGIN}/exec`
const EXE_IDENTITY_CHARACTERS = 256
const EXE_KEY_COMMANDS = [
  "help",
  "ls",
  "new",
  "rm",
  "cp",
  "tag",
  "ssh",
  "whoami",
  "set-region",
  "ssh-key add",
  "share set-private",
  "share port",
  "share set-public",
]

const refused = (message: string) =>
  new CredentialProviderCheckRefusal({ message })

function checkExeKey(input: CredentialProviderCheckInput) {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        input.fetch(EXE_EXEC_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${input.secret}`,
            "content-type": "text/plain",
          },
          body: "whoami",
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }),
      catch: () => refused("exe.dev could not be reached to check the key."),
    })
    if (response.status === 401 || response.status === 403)
      return yield* refused("exe.dev refused the key.")
    if (response.status !== 200)
      return yield* refused(
        `exe.dev answered ${response.status} when the key was checked.`,
      )
    const said = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => refused("exe.dev did not say whose key it is."),
    })
    const line =
      said
        .split("\n")
        .map((text) => text.trim())
        .find((text) => text.length > 0) ?? ""
    return {
      identity:
        line.length > 0 && line.length <= EXE_IDENTITY_CHARACTERS
          ? line
          : `exe.dev key …${input.secret.slice(-4)}`,
    }
  })
}

export const exeAccounts = Provider.make({
  id: EXE_ACCOUNTS_PROVIDER,
  displayName: "exe.dev accounts",
  description: "Checks an exe.dev API key and names its account.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed([]),
    checkCredential: checkExeKey,
  })),
})

export const exeAccountsDeclaration: PluginAccountsDeclaration = {
  kinds: [
    {
      id: EXE_ACCOUNT_KIND,
      label: "exe.dev API key",
      description:
        "A key of your exe.dev account. Outer makes, updates and removes your hosted computers and their Task VMs with it.",
      type: "api_key",
      instructions:
        "Run this in Terminal, where `ssh exe.dev` signs you in, and paste the key it prints.",
      command: `ssh exe.dev "ssh-key generate-api-key --label=outer --exp=never --cmds='${EXE_KEY_COMMANDS.join(",")}'"`,
      site: "exe.dev",
      family: "exe-dev",
    },
  ],
}

export const exeAccountAdapters: NonNullable<
  PluginHostDeclarations["credentialOperationAdapters"]
> = [
  {
    adapterId: "outer.fleet-computer-exe.account-check.v1",
    httpRoutes: [
      {
        subjectProviderId: EXE_ACCOUNT_KIND,
        operation: "account.check",
        method: "POST",
        url: EXE_EXEC_URL,
        sessionAuthorization: "bearer",
      },
    ],
    targetKind: "credentialProviderRegistry",
    targetProviderId: EXE_ACCOUNTS_PROVIDER,
    subjectProviderIds: [EXE_ACCOUNT_KIND],
    operations: ["account.check"],
    timeoutMs: 30000,
  },
]

import { Provider } from "@outer/authoring/runtime"
import type { PluginAccountsDeclaration } from "@outer/gate/contracts/account-settings"
import type { PluginHostDeclarations } from "@outer/gate/contracts/plugin-host-declarations"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import {
  type CredentialProviderCheckInput,
  CredentialProviderCheckRefusal,
  type CredentialProviderOAuthFetch,
  type CredentialProviderRemoveInput,
} from "@outer/services/provider-auth"
import { Effect, Option, Predicate, Schema } from "effect"
import {
  LINQ_ACCOUNT_INFO_URL,
  LINQ_CONTACTS_ADD_URL,
  LINQ_CONTACTS_REMOVE_URL,
} from "#linq/addresses"
import { e164, prettyPhone } from "#linq/phone"

export const LINQ_ACCOUNT_KIND = "linq"
const LINQ_ACCOUNTS_PROVIDER = "linq-accounts"

const AccountInfoSchema = Schema.Struct({
  orgId: Schema.String,
  accountInfo: Schema.NullOr(
    Schema.Struct({
      phones: Schema.Array(Schema.Struct({ phoneNumber: Schema.String })),
      accountLabel: Schema.optional(Schema.String),
    }),
  ),
})

const LinqErrorSchema = Schema.Struct({
  error: Schema.Union([
    Schema.String,
    Schema.Struct({ message: Schema.String }),
  ]),
})

const refused = (message: string) =>
  Effect.fail(new CredentialProviderCheckRefusal({ message }))

function linqCall(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly signal: AbortSignal | undefined
  readonly key: string
  readonly url: string
  readonly body?: Readonly<Record<string, string>>
}) {
  const headers = new Headers({
    accept: "application/json",
    authorization: `Bearer ${input.key}`,
  })
  const init: RequestInit = { method: "GET", headers }
  if (input.body !== undefined) {
    init.method = "POST"
    init.body = JSON.stringify(input.body)
    headers.set("content-type", "application/json")
  }
  if (input.signal !== undefined) init.signal = input.signal
  return Effect.tryPromise({
    try: () => input.fetch(input.url, init),
    catch: () =>
      new CredentialProviderCheckRefusal({
        message: "Linq could not be reached.",
      }),
  })
}

function answeredText(response: Response) {
  return Effect.tryPromise({
    try: () => response.text(),
    catch: () =>
      new CredentialProviderCheckRefusal({
        message: "Linq's answer could not be read.",
      }),
  })
}

function linqRefusal(response: Response) {
  return answeredText(response).pipe(
    Effect.map((text) =>
      Option.match(
        Schema.decodeUnknownOption(Schema.fromJsonString(LinqErrorSchema))(
          text,
        ),
        {
          onNone: () => `Linq answered ${response.status}.`,
          onSome: ({ error }) =>
            Predicate.isString(error) ? error : error.message,
        },
      ),
    ),
  )
}

function linqAccount(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly signal: AbortSignal | undefined
  readonly key: string
}) {
  return Effect.gen(function* () {
    const response = yield* linqCall({ ...input, url: LINQ_ACCOUNT_INFO_URL })
    if (response.status === 401 || response.status === 403)
      return yield* refused("Linq refused the API key.")
    if (response.status !== 200)
      return yield* refused(
        `Linq answered ${response.status} when the key was checked.`,
      )
    const info = yield* answeredText(response).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(AccountInfoSchema)),
      ),
      Effect.catchTag("SchemaError", () =>
        refused("Linq did not say whose key it is."),
      ),
    )
    const line = info.accountInfo?.phones[0]?.phoneNumber
    if (line === undefined)
      return yield* refused(
        "This Linq account has no number yet. Finish signing up with Linq, then add it again.",
      )
    return {
      orgId: info.orgId,
      line,
      shared: info.accountInfo?.accountLabel === "Shared",
    }
  })
}

function checkLinqKey(input: CredentialProviderCheckInput) {
  return Effect.gen(function* () {
    const phone = e164(input.fields.phone ?? "")
    if (Option.isNone(phone))
      return yield* refused(
        "Enter your phone number with its country code, such as +1 415 555 0123.",
      )
    const account = yield* linqAccount({
      fetch: input.fetch,
      signal: input.signal,
      key: input.secret,
    })
    if (account.shared) {
      const added = yield* linqCall({
        fetch: input.fetch,
        signal: input.signal,
        key: input.secret,
        url: LINQ_CONTACTS_ADD_URL,
        body: { orgId: account.orgId, contactPhone: phone.value },
      })
      if (added.status !== 200 && added.status !== 201)
        return yield* refused(
          `Linq did not register ${prettyPhone(phone.value)}: ${yield* linqRefusal(added)}`,
        )
    }
    return {
      identity: phone.value,
      label: `Text ${prettyPhone(account.line)} from ${prettyPhone(phone.value)}`,
    }
  })
}

function removeLinqKey(input: CredentialProviderRemoveInput) {
  return Effect.gen(function* () {
    const account = yield* linqAccount({
      fetch: input.fetch,
      signal: input.signal,
      key: input.secret,
    })
    if (!account.shared) return
    const removed = yield* linqCall({
      fetch: input.fetch,
      signal: input.signal,
      key: input.secret,
      url: LINQ_CONTACTS_REMOVE_URL,
      body: { orgId: account.orgId, contactPhone: input.identity },
    })
    if (removed.status !== 200 && removed.status !== 404)
      yield* refused(
        `Linq did not unregister ${prettyPhone(input.identity)}: ${yield* linqRefusal(removed)}`,
      )
  })
}

export const linqAccounts = Provider.make({
  id: LINQ_ACCOUNTS_PROVIDER,
  displayName: "Linq accounts",
  description:
    "Checks a Linq API key, registers the phone you text from with its line, and names the account by that phone.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed([]),
    checkCredential: checkLinqKey,
    removeCredential: removeLinqKey,
  })),
})

export const linqAccountsDeclaration: PluginAccountsDeclaration = {
  kinds: [
    {
      id: LINQ_ACCOUNT_KIND,
      label: "Linq API key",
      description:
        "The API key of your Linq account and the phone you text your agent from. Outer registers that phone with your Linq number, and texts from it are your own requests.",
      type: "api_key",
      instructions:
        'Make a free Linq account in Terminal: run `npx @linqapp/cli@latest signup --email <your email>`, then the same command with `--code <the code Linq emails you> --name "<your name>"`. It prints your API key once: paste it here. With a Linq account already, make a key at dashboard.linqapp.com/api-tooling.',
      site: "linqapp.com",
      family: "linq",
      fields: [
        {
          key: "phone",
          label: "Your phone number",
          placeholder: "+1 (415) 555-0123",
          format: "phone",
          description:
            "The phone you text your agent from, with its country code. Text your Linq number from it once before your agent can text you.",
        },
      ],
    },
  ],
}

export const linqAccountAdapters: NonNullable<
  PluginHostDeclarations["credentialOperationAdapters"]
> = [
  {
    adapterId: "outer.linq.account.v1",
    httpRoutes: [
      {
        subjectProviderId: LINQ_ACCOUNT_KIND,
        operation: "account.check",
        method: "GET",
        url: LINQ_ACCOUNT_INFO_URL,
        sessionAuthorization: "bearer",
      },
      {
        subjectProviderId: LINQ_ACCOUNT_KIND,
        operation: "account.check",
        method: "POST",
        url: LINQ_CONTACTS_ADD_URL,
        sessionAuthorization: "bearer",
      },
      {
        subjectProviderId: LINQ_ACCOUNT_KIND,
        operation: "account.remove",
        method: "GET",
        url: LINQ_ACCOUNT_INFO_URL,
        sessionAuthorization: "bearer",
      },
      {
        subjectProviderId: LINQ_ACCOUNT_KIND,
        operation: "account.remove",
        method: "POST",
        url: LINQ_CONTACTS_REMOVE_URL,
        sessionAuthorization: "bearer",
      },
    ],
    targetKind: "credentialProviderRegistry",
    targetProviderId: LINQ_ACCOUNTS_PROVIDER,
    subjectProviderIds: [LINQ_ACCOUNT_KIND],
    operations: ["account.check", "account.remove"],
    timeoutMs: 30000,
  },
]

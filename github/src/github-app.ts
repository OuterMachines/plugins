import { createPrivateKey, randomUUID, sign } from "node:crypto"
import {
  type CredentialProviderOAuthFetch,
  type CredentialProviderOAuthLoginCallbacks,
  type CredentialProviderOAuthLoginInput,
  CredentialProviderOAuthRefusal,
  type CredentialProviderOAuthRefusalReason,
  type CredentialProviderOAuthRefreshInput,
} from "@outer/services/provider-auth"
import { Clock, Effect, Option, Schema } from "effect"
import * as Base64Url from "effect/encoding/Base64Url"
import { githubCommitIdentity } from "#github/commit-identity"

export const GITHUB_APP_ACCOUNT_KIND = "github-app"

const GITHUB = "https://github.com"
const GITHUB_API = "https://api.github.com"
const HOMEPAGE = "https://outer.computer"
const NAME_LIMIT = 34
const TRIES = 3

export const GITHUB_APP_CONVERSION_URL = `${GITHUB_API}/app-manifests/*/conversions`
export const GITHUB_APP_INSTALLATIONS_URL = `${GITHUB_API}/app/installations`
export const GITHUB_APP_TOKEN_URL = `${GITHUB_API}/app/installations/*/access_tokens`
export const GITHUB_APP_USER_URL = `${GITHUB_API}/users/*`

const APP_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  workflows: "write",
  actions: "read",
  checks: "read",
  statuses: "read",
  metadata: "read",
}

const OrganizationSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u),
)

const ConversionSchema = Schema.Struct({
  id: Schema.Int,
  slug: Schema.NonEmptyString,
  client_id: Schema.NonEmptyString,
  pem: Schema.NonEmptyString,
})

const InstallationsSchema = Schema.Array(Schema.Struct({ id: Schema.Int }))

const InstallationTokenSchema = Schema.Struct({
  token: Schema.NonEmptyString,
  expires_at: Schema.String,
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

const BotUserSchema = Schema.Struct({ id: Schema.Int })

const AppKeySchema = Schema.Struct({
  appId: Schema.Int,
  clientId: Schema.NonEmptyString,
  installationId: Schema.Int,
  slug: Schema.NonEmptyString,
  botUserId: Schema.NullOr(Schema.Int),
  privateKey: Schema.NonEmptyString,
})
type AppKey = typeof AppKeySchema.Type
type AppSigner = Pick<AppKey, "clientId" | "slug" | "privateKey">

const decodeAppKey = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AppKeySchema),
)

const refusal = (
  reason: CredentialProviderOAuthRefusalReason,
  message: string,
) => new CredentialProviderOAuthRefusal({ reason, message })

const refuse = (
  reason: CredentialProviderOAuthRefusalReason,
  message: string,
) => Effect.fail(refusal(reason, message))

const unreachable = () =>
  refusal(
    "sign_in_unavailable",
    "GitHub could not be reached. Start again in a moment.",
  )

const appJwt = (signer: AppSigner) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const header = Base64Url.encode(
      JSON.stringify({ alg: "RS256", typ: "JWT" }),
    )
    const claims = Base64Url.encode(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: signer.clientId }),
    )
    const signature = yield* Effect.try({
      try: () =>
        sign(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          createPrivateKey(signer.privateKey),
        ),
      catch: () =>
        refusal(
          "authorization_denied",
          `Outer could not sign with ${signer.slug}'s key. Remove the account and add the App again.`,
        ),
    })
    return `${header}.${claims}.${Base64Url.encode(signature)}`
  })

const call = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly method: "GET" | "POST"
  readonly url: string
  readonly bearer?: string
  readonly schema: S
}) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        input.fetch(input.url, {
          method: input.method,
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": "Outer",
            ...(input.bearer === undefined
              ? {}
              : { authorization: `Bearer ${input.bearer}` }),
          },
        }),
      catch: unreachable,
    })
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: unreachable,
    })
    if (
      response.status === 429 ||
      (response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") === "0")
    )
      return yield* refuse(
        "rate_limited",
        "GitHub asked Outer to wait. Start again in a minute.",
      )
    if (response.status < 200 || response.status >= 300)
      return { status: response.status, body: Option.none<S["Type"]>() }
    const body = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(input.schema),
    )(text).pipe(
      Effect.mapError(() =>
        refusal(
          "sign_in_unavailable",
          "GitHub answered in a way Outer did not expect.",
        ),
      ),
    )
    return { status: response.status, body: Option.some(body) }
  })

const asked = (
  callbacks: CredentialProviderOAuthLoginCallbacks,
  prompt: Parameters<CredentialProviderOAuthLoginCallbacks["onPrompt"]>[0],
) =>
  Effect.tryPromise({
    try: () => callbacks.onPrompt(prompt),
    catch: () => refusal("authorization_denied", "The sign-in was stopped."),
  }).pipe(Effect.map((answer) => answer.trim()))

const appName = (
  callbacks: CredentialProviderOAuthLoginCallbacks,
  message: string,
  triesLeft: number,
): Effect.Effect<string, CredentialProviderOAuthRefusal> =>
  Effect.gen(function* () {
    const name = yield* asked(callbacks, {
      message,
      placeholder: "outer-agent",
    })
    if (name.length > 0 && name.length <= NAME_LIMIT) return name
    const again = `A GitHub App's name has 1 to ${NAME_LIMIT} characters.`
    return triesLeft > 1
      ? yield* appName(callbacks, `${again} Name it again.`, triesLeft - 1)
      : yield* refuse("authorization_denied", `${again} Start again.`)
  })

const appOrganization = (callbacks: CredentialProviderOAuthLoginCallbacks) =>
  Effect.gen(function* () {
    const organization = yield* asked(callbacks, {
      message:
        "Create it in a GitHub organization? Name the organization, or leave this empty to create it on your own account. An App made on your account can be installed only on your own repositories.",
      placeholder: "Your own account",
      allowEmpty: true,
    })
    if (organization.length === 0) return null
    return yield* Schema.decodeUnknownEffect(OrganizationSchema)(
      organization,
    ).pipe(
      Effect.mapError(() =>
        refusal(
          "authorization_denied",
          `${organization} is not a GitHub organization's name. Start again.`,
        ),
      ),
    )
  })

const browserBack = (onReturn: () => Promise<string>) =>
  Effect.tryPromise({
    try: onReturn,
    catch: () =>
      refusal(
        "authorization_expired",
        "GitHub's page did not come back to Outer before the sign-in ended. Start again.",
      ),
  }).pipe(Effect.map((search) => new URLSearchParams(search)))

const installed = (input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly callbacks: CredentialProviderOAuthLoginCallbacks
  readonly onReturn: () => Promise<string>
  readonly signer: AppSigner
  readonly triesLeft: number
}): Effect.Effect<number, CredentialProviderOAuthRefusal> =>
  Effect.gen(function* () {
    input.callbacks.onAuth({
      url: `${GITHUB}/apps/${input.signer.slug}/installations/new`,
      instructions: `Install ${input.signer.slug} on the repositories your agents may use. It reaches only those.`,
    })
    yield* browserBack(input.onReturn)
    const listed = yield* call({
      fetch: input.fetch,
      method: "GET",
      url: GITHUB_APP_INSTALLATIONS_URL,
      bearer: yield* appJwt(input.signer),
      schema: InstallationsSchema,
    })
    const found = Option.flatMapNullishOr(
      listed.body,
      (installations) => installations[0]?.id,
    )
    if (Option.isSome(found)) return found.value
    return input.triesLeft > 1
      ? yield* installed({ ...input, triesLeft: input.triesLeft - 1 })
      : yield* refuse(
          "authorization_denied",
          `${input.signer.slug} is not installed on any repository, so Outer has no token to give your agents. Install it on GitHub, then add it again.`,
        )
  })

const installationToken = (fetch: CredentialProviderOAuthFetch, key: AppKey) =>
  Effect.gen(function* () {
    const minted = yield* call({
      fetch,
      method: "POST",
      url: `${GITHUB_API}/app/installations/${key.installationId}/access_tokens`,
      bearer: yield* appJwt(key),
      schema: InstallationTokenSchema,
    })
    if (Option.isNone(minted.body))
      return yield* refuse(
        "authorization_denied",
        minted.status === 404
          ? `${key.slug} is no longer installed. Install it again on GitHub, or remove the account.`
          : `GitHub refused ${key.slug} a token (${minted.status}).`,
      )
    const expires = Date.parse(minted.body.value.expires_at)
    return {
      token: minted.body.value.token,
      expires: Number.isFinite(expires)
        ? expires
        : (yield* Clock.currentTimeMillis) + 3_600_000,
      permissions: minted.body.value.permissions ?? {},
    }
  })

const appCommitIdentity = (key: Pick<AppKey, "slug" | "botUserId">) =>
  key.botUserId === null
    ? {}
    : {
        commitIdentity: githubCommitIdentity({
          login: `${key.slug}[bot]`,
          id: key.botUserId,
        }),
      }

export function loginGitHubApp(input: CredentialProviderOAuthLoginInput) {
  return Effect.gen(function* () {
    const callbacks = input.callbacks
    const returnUrl = callbacks.returnUrl
    const onReturn = callbacks.onReturn
    if (returnUrl === undefined || onReturn === undefined)
      return yield* refuse(
        "sign_in_unavailable",
        "Creating a GitHub App needs your browser to come back to this Outer, and this sign-in was started where it cannot.",
      )
    const name = yield* appName(
      callbacks,
      `Name the GitHub App your agents act as. GitHub shows it on their pushes and pull requests as <name>[bot], and no one else on GitHub may have the name. At most ${NAME_LIMIT} characters.`,
      TRIES,
    )
    const organization = yield* appOrganization(callbacks)
    const state = randomUUID()
    const creation = new URL(
      organization === null
        ? `${GITHUB}/settings/apps/new`
        : `${GITHUB}/organizations/${organization}/settings/apps/new`,
    )
    creation.searchParams.set("state", state)
    callbacks.onAuth({
      url: creation.toString(),
      form: {
        manifest: JSON.stringify({
          name,
          url: HOMEPAGE,
          description:
            "The GitHub identity of Outer's agents. Outer keeps its key on your computer and gives agents only an hour's token at a time, through its proxy.",
          public: false,
          redirect_url: returnUrl,
          setup_url: returnUrl,
          setup_on_update: false,
          default_permissions: APP_PERMISSIONS,
        }),
      },
      instructions:
        "Outer opens GitHub with the App's name and permissions filled in. Press Create GitHub App there.",
    })
    const created = yield* browserBack(onReturn)
    const code = created.get("code")
    if (created.get("state") !== state || code === null || code.length === 0)
      return yield* refuse(
        "authorization_denied",
        "GitHub's page came back without this sign-in's App, so Outer used nothing from it. Start again.",
      )
    const converted = yield* call({
      fetch: input.fetch,
      method: "POST",
      url: `${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`,
      schema: ConversionSchema,
    })
    if (Option.isNone(converted.body))
      return yield* refuse(
        "authorization_expired",
        "GitHub no longer holds the new App for Outer to collect; it keeps it for an hour. Start again.",
      )
    const app = converted.body.value
    const signer: AppSigner = {
      clientId: app.client_id,
      slug: app.slug,
      privateKey: app.pem,
    }
    const bot = yield* call({
      fetch: input.fetch,
      method: "GET",
      url: `${GITHUB_API}/users/${encodeURIComponent(`${app.slug}[bot]`)}`,
      schema: BotUserSchema,
    })
    const installationId = yield* installed({
      fetch: input.fetch,
      callbacks,
      onReturn,
      signer,
      triesLeft: TRIES,
    })
    const key: AppKey = {
      ...signer,
      appId: app.id,
      installationId,
      botUserId: Option.getOrNull(Option.map(bot.body, (user) => user.id)),
    }
    const minted = yield* installationToken(input.fetch, key)
    return {
      access: minted.token,
      refresh: JSON.stringify(key),
      expires: minted.expires,
      accountId: `${app.slug}[bot]`,
      scopes: minted.permissions.contents === "write" ? ["repo"] : [],
      ...appCommitIdentity(key),
    }
  })
}

export function refreshGitHubApp(input: CredentialProviderOAuthRefreshInput) {
  return Effect.gen(function* () {
    const key = yield* decodeAppKey(input.credentials.refresh).pipe(
      Effect.mapError(() =>
        refusal(
          "authorization_denied",
          "This GitHub App account's key could not be read. Remove it and add the App again.",
        ),
      ),
    )
    const minted = yield* installationToken(input.fetch, key)
    return {
      access: minted.token,
      refresh: input.credentials.refresh,
      expires: minted.expires,
      accountId: `${key.slug}[bot]`,
      scopes: minted.permissions.contents === "write" ? ["repo"] : [],
      ...appCommitIdentity(key),
    }
  })
}

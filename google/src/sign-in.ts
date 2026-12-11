import { createHash, randomBytes } from "node:crypto"
import {
  type CredentialProviderOAuthClient,
  type CredentialProviderOAuthCredentials,
  type CredentialProviderOAuthFetch,
  type CredentialProviderOAuthLoginInput,
  CredentialProviderOAuthRefusal,
  type CredentialProviderOAuthRefusalReason,
  type CredentialProviderOAuthRefreshInput,
} from "@outer/services/provider-auth"
import { Clock, Effect, Option, Schema, type Types } from "effect"

export const GOOGLE_ACCOUNT_KIND = "google"
const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"

const IDENTITY_SCOPES = ["openid", "email"]
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

const TokenSchema = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number,
  refresh_token: Schema.optional(Schema.NonEmptyString),
  scope: Schema.optional(Schema.String),
  id_token: Schema.optional(Schema.String),
})

const TokenErrorSchema = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optional(Schema.String),
})

const IdentitySchema = Schema.Struct({
  email: Schema.NonEmptyString,
  email_verified: Schema.Literal(true),
  iss: Schema.Literals(["https://accounts.google.com", "accounts.google.com"]),
  aud: Schema.String,
})

const decodeToken = Schema.decodeUnknownOption(
  Schema.fromJsonString(TokenSchema),
)
const decodeTokenError = Schema.decodeUnknownOption(
  Schema.fromJsonString(TokenErrorSchema),
)
const decodeIdentity = Schema.decodeUnknownOption(
  Schema.fromJsonString(IdentitySchema),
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
    "Google could not be reached. Start again in a moment.",
  )

const base64Url = (bytes: Buffer) => bytes.toString("base64url")

const grantedScopes = (scope: string | undefined) =>
  (scope ?? "")
    .split(/\s+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

const emailOf = (idToken: string | undefined, expectedAud: string) =>
  Option.flatMap(Option.fromNullishOr(idToken?.split(".")[1]), (payload) =>
    Option.flatMap(
      decodeIdentity(Buffer.from(payload, "base64url").toString("utf8")),
      (identity) =>
        identity.aud === expectedAud
          ? Option.some(identity.email.trim().toLowerCase())
          : Option.none(),
    ),
  )

const needClient = (client: CredentialProviderOAuthClient | undefined) =>
  client === undefined
    ? refuse(
        "sign_in_unavailable",
        "Enter your Google OAuth client's ID and secret on the Google plugin's page first.",
      )
    : Effect.succeed(client)

const askedToken = (input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly form: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        input.fetch(GOOGLE_TOKEN_URL, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(input.form).toString(),
        }),
      catch: unreachable,
    })
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: unreachable,
    })
    if (response.status === 429)
      return yield* refuse(
        "rate_limited",
        "Google asked Outer to wait. Start again in a minute.",
      )
    if (response.status !== 200) {
      const failed = decodeTokenError(text)
      const said = Option.match(failed, {
        onNone: () => `Google answered ${response.status}.`,
        onSome: (error) =>
          error.error === "invalid_client"
            ? "Google does not know that OAuth client, or its secret is wrong. Check the client's ID and secret on the Google plugin's page."
            : `Google refused the sign-in: ${error.error_description ?? error.error}.`,
      })
      return yield* refuse("authorization_denied", said)
    }
    return yield* Option.match(decodeToken(text), {
      onNone: () =>
        refuse(
          "sign_in_unavailable",
          "Google answered in a way Outer did not expect.",
        ),
      onSome: Effect.succeed,
    })
  })

const browserBack = (onReturn: () => Promise<string>) =>
  Effect.tryPromise({
    try: onReturn,
    catch: () =>
      refusal(
        "authorization_expired",
        "Google's page did not come back to Outer before the sign-in ended. Start again.",
      ),
  }).pipe(Effect.map((search) => new URLSearchParams(search)))

const loopbackReturn = (returnUrl: string | undefined) => {
  if (returnUrl === undefined || !URL.canParse(returnUrl)) return Option.none()
  const parsed = new URL(returnUrl)
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)
    ? Option.some(returnUrl)
    : Option.none()
}

export function loginGoogle(input: CredentialProviderOAuthLoginInput) {
  return Effect.gen(function* () {
    const client = yield* needClient(input.client)
    const callbacks = input.callbacks
    const onReturn = callbacks.onReturn
    const returned = loopbackReturn(callbacks.returnUrl)
    if (onReturn === undefined || Option.isNone(returned))
      return yield* refuse(
        "sign_in_unavailable",
        "Google sends a sign-in back only to this computer's own address. Open Outer on the computer it runs on, at localhost, and sign in from there.",
      )
    const redirectUri = returned.value
    const verifier = base64Url(randomBytes(48))
    const challenge = base64Url(createHash("sha256").update(verifier).digest())
    const state = base64Url(randomBytes(24))
    const scopes = [...new Set([...IDENTITY_SCOPES, ...(input.scopes ?? [])])]
    const page = new URL(GOOGLE_AUTHORIZE_URL)
    page.searchParams.set("client_id", client.id)
    page.searchParams.set("redirect_uri", redirectUri)
    page.searchParams.set("response_type", "code")
    page.searchParams.set("scope", scopes.join(" "))
    page.searchParams.set("state", state)
    page.searchParams.set("code_challenge", challenge)
    page.searchParams.set("code_challenge_method", "S256")
    page.searchParams.set("access_type", "offline")
    page.searchParams.set("prompt", "consent")
    page.searchParams.set("include_granted_scopes", "true")
    if (input.loginHint !== undefined)
      page.searchParams.set("login_hint", input.loginHint)
    const returning = onReturn()
    void Promise.resolve(
      callbacks.onAuth({
        url: page.toString(),
        instructions:
          "Leave ticked every permission you want your agents to have; a plugin whose permission you untick asks again in its Space.",
      }),
    ).catch(() => undefined)
    const back = yield* browserBack(() => returning)
    if (back.get("state") !== state)
      return yield* refuse(
        "authorization_denied",
        "Google's page came back without this sign-in, so Outer used nothing from it. Start again.",
      )
    const denied = back.get("error")
    if (denied !== null)
      return yield* refuse(
        "authorization_denied",
        denied === "access_denied"
          ? "You declined on Google's page, so no account was added."
          : `Google stopped the sign-in: ${denied}.`,
      )
    const code = back.get("code")
    if (code === null || code.length === 0)
      return yield* refuse(
        "authorization_denied",
        "Google's page came back without a code. Start again.",
      )
    const token = yield* askedToken({
      fetch: input.fetch,
      form: {
        grant_type: "authorization_code",
        code,
        client_id: client.id,
        client_secret: client.secret,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
    })
    const email = emailOf(token.id_token, client.id)
    if (Option.isNone(email))
      return yield* refuse(
        "authorization_denied",
        "Google did not say which account signed in. Start again and leave your email address ticked.",
      )
    if (token.refresh_token === undefined)
      return yield* refuse(
        "authorization_denied",
        "Google gave no lasting sign-in. Remove Outer's access in your Google Account's connections, then sign in again.",
      )
    const now = yield* Clock.currentTimeMillis
    return {
      access: token.access_token,
      refresh: token.refresh_token,
      expires: now + token.expires_in * 1000,
      accountId: email.value,
      scopes: grantedScopes(token.scope),
    }
  })
}

export function refreshGoogle(input: CredentialProviderOAuthRefreshInput) {
  return Effect.gen(function* () {
    const client = yield* needClient(input.client)
    const token = yield* askedToken({
      fetch: input.fetch,
      form: {
        grant_type: "refresh_token",
        refresh_token: input.credentials.refresh,
        client_id: client.id,
        client_secret: client.secret,
      },
    })
    const now = yield* Clock.currentTimeMillis
    const scopes = grantedScopes(token.scope)
    const refreshed: Types.Mutable<CredentialProviderOAuthCredentials> = {
      access: token.access_token,
      refresh: token.refresh_token ?? input.credentials.refresh,
      expires: now + token.expires_in * 1000,
    }
    if (input.credentials.accountId !== undefined)
      refreshed.accountId = input.credentials.accountId
    if (scopes.length > 0) refreshed.scopes = scopes
    return refreshed
  })
}

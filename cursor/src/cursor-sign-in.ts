import {
  type CredentialProviderOAuthCredentials,
  type CredentialProviderOAuthFetch,
  type CredentialProviderOAuthLoginInput,
  CredentialProviderOAuthRefusal,
} from "@outer/services/provider-auth"
import {
  Clock,
  Data,
  Duration,
  Effect,
  Option,
  Predicate,
  Schema,
} from "effect"
import * as Crypto from "@outer/utils/crypto"
import * as Base64Url from "effect/encoding/Base64Url"
import * as NodeCrypto from "@outer/utils/node-crypto"

const CURSOR_WEBSITE_URL = "https://cursor.com"
const CURSOR_API_URL = "https://api2.cursor.sh"
const CURSOR_SIGN_IN_POLL_URL = `${CURSOR_API_URL}/auth/poll`
const CURSOR_CREATE_API_KEY_URL = `${CURSOR_API_URL}/aiserver.v1.DashboardService/CreateUserApiKey`
const CURSOR_GET_ME_URL = `${CURSOR_API_URL}/aiserver.v1.DashboardService/GetMe`
const CURSOR_SIGN_IN_KEY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000
const CURSOR_SIGN_IN_LIFETIME_MS = 15 * 60 * 1000
const CURSOR_SIGN_IN_POLL_MS = 1_000
const CURSOR_SIGN_IN_POLL_LIMIT_MS = 10_000

const CURSOR_SIGN_IN_STEPS = {
  poll: "waiting for the browser sign-in",
  mint: "making Outer's Cursor key",
  identity: "reading the Cursor account",
} as const

class CursorSignInFailed extends Data.TaggedError("CursorSignInFailed")<{
  readonly step: keyof typeof CURSOR_SIGN_IN_STEPS
  readonly status?: number
}> {}

function cursorSignInFailureMessage(failure: {
  readonly step: keyof typeof CURSOR_SIGN_IN_STEPS
  readonly status?: number
}) {
  return `Cursor sign-in stopped while ${CURSOR_SIGN_IN_STEPS[failure.step]}${failure.status === undefined ? "" : ` (HTTP ${failure.status})`}.`
}

const SessionTokensSchema = Schema.Struct({
  accessToken: Schema.NonEmptyString,
  refreshToken: Schema.String,
})
const ApiKeyResponseSchema = Schema.Struct({ apiKey: Schema.NonEmptyString })
const MeResponseSchema = Schema.Struct({
  email: Schema.optional(Schema.String),
})

function base64Url(bytes: Uint8Array) {
  return Base64Url.encode(bytes)
}

function cursorSignInChallenge() {
  return Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto
    const verifier = base64Url(yield* crypto.randomBytes(32))
    const challenge = base64Url(
      yield* crypto.digest("SHA-256", new TextEncoder().encode(verifier)),
    )
    const uuid = yield* crypto.randomUUIDv4
    const url = new URL("/loginDeepControl", CURSOR_WEBSITE_URL)
    url.searchParams.set("challenge", challenge)
    url.searchParams.set("uuid", uuid)
    url.searchParams.set("mode", "login")
    url.searchParams.set("redirectTarget", "sdk")
    return { verifier, uuid, url: url.toString() }
  })
}

function post(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly url: string
  readonly step: CursorSignInFailed["step"]
  readonly headers: Readonly<Record<string, string>>
  readonly body: Schema.Json
}) {
  return Effect.tryPromise({
    try: (signal) =>
      input.fetch(input.url, {
        method: "POST",
        headers: { ...input.headers, "content-type": "application/json" },
        body: JSON.stringify(input.body),
        signal,
      }),
    catch: () => new CursorSignInFailed({ step: input.step }),
  })
}

function readJson<A, I>(
  response: Response,
  schema: Schema.Codec<A, I>,
  step: CursorSignInFailed["step"],
) {
  return Effect.tryPromise({
    try: () => response.text(),
    catch: () => new CursorSignInFailed({ step }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.mapError(() => new CursorSignInFailed({ step })),
  )
}

function pollForSession(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly uuid: string
  readonly verifier: string
  readonly deadline: number
}) {
  return Effect.gen(function* () {
    let attempt = 0
    while (true) {
      const response = yield* post({
        fetch: input.fetch,
        url: CURSOR_SIGN_IN_POLL_URL,
        step: "poll",
        headers: { accept: "application/json" },
        body: { uuid: input.uuid, verifier: input.verifier },
      })
      if (response.ok) {
        const tokens = yield* readJson(response, SessionTokensSchema, "poll")
        return tokens
      }
      if (response.status === 429)
        return yield* new CredentialProviderOAuthRefusal({
          reason: "rate_limited",
        })
      if (response.status !== 404)
        return yield* new CursorSignInFailed({
          step: "poll",
          status: response.status,
        })
      const remaining = input.deadline - (yield* Clock.currentTimeMillis)
      if (remaining <= 0)
        return yield* new CredentialProviderOAuthRefusal({
          reason: "authorization_expired",
        })
      attempt += 1
      yield* Effect.sleep(
        Duration.millis(
          Math.min(
            CURSOR_SIGN_IN_POLL_MS * 1.2 ** attempt,
            CURSOR_SIGN_IN_POLL_LIMIT_MS,
            remaining,
          ),
        ),
      )
    }
  })
}

function connectHeaders(accessToken: string) {
  return {
    authorization: `Bearer ${accessToken}`,
    "connect-protocol-version": "1",
  }
}

function mintApiKey(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly accessToken: string
  readonly expiresAt: number
}) {
  return Effect.gen(function* () {
    const response = yield* post({
      fetch: input.fetch,
      url: CURSOR_CREATE_API_KEY_URL,
      step: "mint",
      headers: connectHeaders(input.accessToken),
      body: { name: "Outer", expiresAt: String(input.expiresAt) },
    })
    if (!response.ok)
      return yield* new CursorSignInFailed({
        step: "mint",
        status: response.status,
      })
    return (yield* readJson(response, ApiKeyResponseSchema, "mint")).apiKey
  })
}

function accountEmail(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly accessToken: string
}) {
  return Effect.gen(function* () {
    const response = yield* post({
      fetch: input.fetch,
      url: CURSOR_GET_ME_URL,
      step: "identity",
      headers: connectHeaders(input.accessToken),
      body: {},
    })
    if (!response.ok) return Option.none<string>()
    const me = yield* readJson(response, MeResponseSchema, "identity")
    return Option.fromNullishOr(me.email?.trim() || undefined)
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
}

export function loginCursorInBrowser(input: CredentialProviderOAuthLoginInput) {
  return Effect.gen(function* () {
    if (!Predicate.isFunction(input.fetch))
      return yield* Effect.die(
        new Error("Cursor sign-in requires an enrolled host transport."),
      )
    const started = yield* Clock.currentTimeMillis
    const challenge = yield* cursorSignInChallenge()
    input.callbacks.onAuth({
      url: challenge.url,
      instructions: "Sign in to Cursor in your browser, then come back here.",
    })
    const session = yield* pollForSession({
      fetch: input.fetch,
      uuid: challenge.uuid,
      verifier: challenge.verifier,
      deadline: started + CURSOR_SIGN_IN_LIFETIME_MS,
    })
    const expires =
      (yield* Clock.currentTimeMillis) + CURSOR_SIGN_IN_KEY_LIFETIME_MS
    const apiKey = yield* mintApiKey({
      fetch: input.fetch,
      accessToken: session.accessToken,
      expiresAt: expires,
    })
    const email = yield* accountEmail({
      fetch: input.fetch,
      accessToken: session.accessToken,
    })
    const credentials: CredentialProviderOAuthCredentials = {
      access: apiKey,
      refresh: apiKey,
      expires,
    }
    return Option.isSome(email)
      ? { ...credentials, accountId: email.value }
      : credentials
  }).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.catch((error) =>
      error._tag === "CredentialProviderOAuthRefusal"
        ? Effect.fail(error)
        : Effect.die(
            new Error(
              error._tag === "CursorSignInFailed"
                ? cursorSignInFailureMessage(error)
                : `Cursor sign-in stopped while starting: ${error.message}`,
            ),
          ),
    ),
  )
}

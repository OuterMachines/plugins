import { Provider } from "@outer/authoring/runtime"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import {
  type CredentialProviderDescriptor,
  type CredentialProviderOAuthCredentials,
  type CredentialProviderOAuthFetch,
  type CredentialProviderOAuthLoginInput,
  CredentialProviderOAuthRefusal,
  type CredentialProviderOAuthRefusalReason,
  type CredentialProviderOAuthRefreshInput,
} from "@outer/services/provider-auth"
import {
  Clock,
  Data,
  Duration,
  Effect,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect"
import * as Base64Url from "effect/encoding/Base64Url"

const OPENAI_CREDENTIAL_PROVIDER_REGISTRY_ID = "openai-credentials"
const CHATGPT_CREDENTIAL_PROVIDER_ID = "openai-codex"
const OPENAI_API_KEY_CREDENTIAL_PROVIDER_ID = "openai"
const OPENAI_ACCOUNT_PROVIDER_ID = "openai"

const CHATGPT_AUTH_ISSUER = "https://auth.openai.com"
const CHATGPT_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const CHATGPT_DEVICE_USER_CODE_URL = `${CHATGPT_AUTH_ISSUER}/api/accounts/deviceauth/usercode`
const CHATGPT_DEVICE_TOKEN_URL = `${CHATGPT_AUTH_ISSUER}/api/accounts/deviceauth/token`
const CHATGPT_OAUTH_TOKEN_URL = `${CHATGPT_AUTH_ISSUER}/oauth/token`
const CHATGPT_OAUTH_REFRESH_SCOPE = "openid profile email"
const CHATGPT_DEVICE_VERIFICATION_URL = `${CHATGPT_AUTH_ISSUER}/codex/device`
const CHATGPT_DEVICE_REDIRECT_URI = `${CHATGPT_AUTH_ISSUER}/deviceauth/callback`
const CHATGPT_DEVICE_CODE_LIFETIME_SECONDS = 15 * 60
const CHATGPT_DEFAULT_POLL_INTERVAL_SECONDS = 5
const CHATGPT_MINIMUM_POLL_INTERVAL_SECONDS = 1
const CHATGPT_RATE_LIMIT_BACKOFF_SECONDS = 5
const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth"

const chatGptCredentialProvider: CredentialProviderDescriptor = {
  id: CHATGPT_CREDENTIAL_PROVIDER_ID,
  accountProviderId: OPENAI_ACCOUNT_PROVIDER_ID,
  providerId: CHATGPT_CREDENTIAL_PROVIDER_ID,
  listPriceProviderId: OPENAI_API_KEY_CREDENTIAL_PROVIDER_ID,
  name: "ChatGPT",
  description:
    "Your ChatGPT subscription. The computer you sign in on keeps the sign-in, refreshes it and lends your other computers short-lived access; agents never see it.",
  methods: [
    {
      type: "device_code",
      label: "ChatGPT sign-in",
      instructions:
        "Device code sign-in may need to be turned on in ChatGPT's security settings.",
      billing: "subscription",
    },
  ],
  credentialHeaders: { "chatgpt-account-id": "accountId" },
  oauth: { name: "ChatGPT", usesCallbackServer: false },
  metadata: { source: "openai-device-code" },
}

const openaiApiKeyCredentialProvider: CredentialProviderDescriptor = {
  id: OPENAI_API_KEY_CREDENTIAL_PROVIDER_ID,
  accountProviderId: OPENAI_ACCOUNT_PROVIDER_ID,
  providerId: OPENAI_API_KEY_CREDENTIAL_PROVIDER_ID,
  name: "OpenAI API key",
  description:
    "Your OpenAI API key, billed to your OpenAI account. Outer adds it to model calls at its egress, so agents never see it.",
  methods: [{ type: "api_key", label: "OpenAI API key" }],
}

export const openaiCredentialProviders = [
  chatGptCredentialProvider,
  openaiApiKeyCredentialProvider,
]

class ChatGptSignInFailed extends Data.TaggedError("ChatGptSignInFailed")<{
  readonly step: "user_code" | "poll" | "exchange" | "refresh" | "credential"
}> {}

type ChatGptSignInError = CredentialProviderOAuthRefusal | ChatGptSignInFailed

const IntervalSchema = Schema.Union([
  Schema.Number,
  Schema.NumberFromString,
]).check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))

const UserCodeResponseSchema = Schema.Struct({
  device_auth_id: Schema.NonEmptyString,
  user_code: Schema.optional(Schema.NonEmptyString),
  usercode: Schema.optional(Schema.NonEmptyString),
  interval: Schema.optional(IntervalSchema),
})

const PollErrorResponseSchema = Schema.Struct({
  error: Schema.Union([Schema.String, Schema.Struct({ code: Schema.String })]),
})
const decodePollError = Schema.decodeUnknownOption(
  Schema.fromJsonString(PollErrorResponseSchema),
)

const DeviceTokenResponseSchema = Schema.Struct({
  authorization_code: Schema.NonEmptyString,
  code_verifier: Schema.NonEmptyString,
})

const TokenResponseSchema = Schema.Struct({
  id_token: Schema.optional(Schema.String),
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.optional(Schema.Number.check(Schema.isFinite())),
})

const RefreshResponseSchema = Schema.Struct({
  id_token: Schema.optional(Schema.String),
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number.check(Schema.isFinite())),
})

const JwtClaimsSchema = Schema.Struct({
  exp: Schema.optional(Schema.Number.check(Schema.isFinite())),
  [CHATGPT_AUTH_CLAIM]: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
    }),
  ),
})
const decodeJwtClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(JwtClaimsSchema),
)

const refuse = (reason: CredentialProviderOAuthRefusalReason) =>
  Effect.fail(new CredentialProviderOAuthRefusal({ reason }))

const fail = (step: ChatGptSignInFailed["step"]) =>
  Effect.fail(new ChatGptSignInFailed({ step }))

function post(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly url: string
  readonly step: ChatGptSignInFailed["step"]
  readonly body:
    | { readonly kind: "json"; readonly values: Record<string, string> }
    | { readonly kind: "form"; readonly values: Record<string, string> }
}) {
  return Effect.tryPromise({
    try: (signal) =>
      input.fetch(input.url, {
        method: "POST",
        headers: {
          "content-type":
            input.body.kind === "json"
              ? "application/json"
              : "application/x-www-form-urlencoded",
        },
        body:
          input.body.kind === "json"
            ? JSON.stringify(input.body.values)
            : new URLSearchParams(input.body.values).toString(),
        signal,
      }),
    catch: () => new ChatGptSignInFailed({ step: input.step }),
  })
}

function readJson<A, I>(
  response: Response,
  schema: Schema.Codec<A, I>,
  step: ChatGptSignInFailed["step"],
) {
  return Effect.tryPromise({
    try: () => response.text(),
    catch: () => new ChatGptSignInFailed({ step }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.mapError(() => new ChatGptSignInFailed({ step })),
  )
}

function discard(response: Response) {
  return Effect.tryPromise(() =>
    response.body ? response.body.cancel() : Promise.resolve(),
  ).pipe(Effect.ignore)
}

function jwtClaims(token: string | undefined) {
  if (!token) return Option.none()
  const payload = token.split(".")[1]
  if (!payload) return Option.none()
  const decoded = Base64Url.decodeString(payload)
  return Result.isSuccess(decoded)
    ? decodeJwtClaims(decoded.success)
    : Option.none()
}

function accountIdFrom(tokens: ReadonlyArray<string | undefined>) {
  for (const token of tokens) {
    const accountId = jwtClaims(token).pipe(
      Option.flatMap((claims) =>
        Option.fromNullishOr(claims[CHATGPT_AUTH_CLAIM]?.chatgpt_account_id),
      ),
      Option.map((value) => value.trim()),
      Option.filter((value) => value.length > 0),
    )
    if (Option.isSome(accountId)) return accountId
  }
  return Option.none<string>()
}

function credentialsFrom(input: {
  readonly now: number
  readonly accessToken: string
  readonly refreshToken: string
  readonly idToken: string | undefined
  readonly expiresInSeconds: number | undefined
  readonly previousAccountId: string | undefined
}) {
  return Effect.gen(function* () {
    const expires =
      input.expiresInSeconds !== undefined
        ? input.now + input.expiresInSeconds * 1000
        : Option.match(jwtClaims(input.accessToken), {
            onNone: () => undefined,
            onSome: (claims) =>
              claims.exp === undefined ? undefined : claims.exp * 1000,
          })
    if (expires === undefined) return yield* fail("credential")
    const accountId = Option.getOrUndefined(
      accountIdFrom([input.idToken, input.accessToken]),
    )
    const credentials: CredentialProviderOAuthCredentials = {
      access: input.accessToken,
      refresh: input.refreshToken,
      expires,
    }
    const account = accountId ?? input.previousAccountId
    return account ? { ...credentials, accountId: account } : credentials
  })
}

function pollIntervalSeconds(interval: number | undefined) {
  if (interval === undefined || interval <= 0)
    return CHATGPT_DEFAULT_POLL_INTERVAL_SECONDS
  return Math.max(interval, CHATGPT_MINIMUM_POLL_INTERVAL_SECONDS)
}

function pollRefusal(response: Response) {
  return Effect.tryPromise({
    try: () => response.text(),
    catch: () => new ChatGptSignInFailed({ step: "poll" }),
  }).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.flatMap((text): Effect.Effect<never, ChatGptSignInError> => {
      const code = decodePollError(text).pipe(
        Option.map((body) =>
          Predicate.isString(body.error) ? body.error : body.error.code,
        ),
        Option.getOrUndefined,
      )
      if (code === "access_denied" || code === "authorization_declined")
        return refuse("authorization_denied")
      if (code === "expired_token") return refuse("authorization_expired")
      return fail("poll")
    }),
  )
}

function requestUserCode(fetch: CredentialProviderOAuthFetch) {
  return Effect.gen(function* () {
    const response = yield* post({
      fetch,
      url: CHATGPT_DEVICE_USER_CODE_URL,
      step: "user_code",
      body: { kind: "json", values: { client_id: CHATGPT_OAUTH_CLIENT_ID } },
    })
    if (!response.ok) {
      yield* discard(response)
      if (response.status === 404) return yield* refuse("sign_in_unavailable")
      if (response.status === 429) return yield* refuse("rate_limited")
      return yield* fail("user_code")
    }
    const body = yield* readJson(response, UserCodeResponseSchema, "user_code")
    const userCode = body.user_code ?? body.usercode
    if (!userCode) return yield* fail("user_code")
    return {
      deviceAuthId: body.device_auth_id,
      userCode,
      intervalSeconds: pollIntervalSeconds(body.interval),
    }
  })
}

function pollForAuthorization(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly deviceAuthId: string
  readonly userCode: string
  readonly intervalSeconds: number
  readonly deadline: number
}) {
  return Effect.gen(function* () {
    let intervalSeconds = input.intervalSeconds
    while (true) {
      const response = yield* post({
        fetch: input.fetch,
        url: CHATGPT_DEVICE_TOKEN_URL,
        step: "poll",
        body: {
          kind: "json",
          values: {
            device_auth_id: input.deviceAuthId,
            user_code: input.userCode,
          },
        },
      })
      if (response.ok)
        return yield* readJson(response, DeviceTokenResponseSchema, "poll")
      if (response.status === 429)
        intervalSeconds += CHATGPT_RATE_LIMIT_BACKOFF_SECONDS
      else if (response.status !== 403 && response.status !== 404)
        return yield* pollRefusal(response)
      yield* discard(response)
      const remaining = input.deadline - (yield* Clock.currentTimeMillis)
      if (remaining <= 0) return yield* refuse("authorization_expired")
      yield* Effect.sleep(
        Duration.millis(Math.min(intervalSeconds * 1000, remaining)),
      )
      if ((yield* Clock.currentTimeMillis) >= input.deadline)
        return yield* refuse("authorization_expired")
    }
  })
}

function exchangeAuthorizationCode(input: {
  readonly fetch: CredentialProviderOAuthFetch
  readonly authorizationCode: string
  readonly codeVerifier: string
}) {
  return Effect.gen(function* () {
    const response = yield* post({
      fetch: input.fetch,
      url: CHATGPT_OAUTH_TOKEN_URL,
      step: "exchange",
      body: {
        kind: "form",
        values: {
          grant_type: "authorization_code",
          client_id: CHATGPT_OAUTH_CLIENT_ID,
          code: input.authorizationCode,
          redirect_uri: CHATGPT_DEVICE_REDIRECT_URI,
          code_verifier: input.codeVerifier,
        },
      },
    })
    if (!response.ok) {
      yield* discard(response)
      return yield* response.status === 429
        ? refuse("rate_limited")
        : fail("exchange")
    }
    const tokens = yield* readJson(response, TokenResponseSchema, "exchange")
    return yield* credentialsFrom({
      now: yield* Clock.currentTimeMillis,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresInSeconds: tokens.expires_in,
      previousAccountId: undefined,
    })
  })
}

function unexpected(error: ChatGptSignInError) {
  return error._tag === "CredentialProviderOAuthRefusal"
    ? Effect.fail(error)
    : Effect.die(new Error("ChatGPT sign-in did not complete."))
}

function requireChatGpt(providerId: string, fetch: unknown) {
  if (!Predicate.isFunction(fetch))
    return Effect.die(new Error("OAuth requires an enrolled host transport."))
  if (providerId !== CHATGPT_CREDENTIAL_PROVIDER_ID)
    return Effect.die(
      new Error(`Unsupported OpenAI credential provider "${providerId}".`),
    )
  return Effect.void
}

function loginChatGptWithDeviceCode(input: CredentialProviderOAuthLoginInput) {
  return Effect.gen(function* () {
    yield* requireChatGpt(input.providerId, input.fetch)
    const started = yield* Clock.currentTimeMillis
    const device = yield* requestUserCode(input.fetch)
    input.callbacks.onDeviceCode({
      userCode: device.userCode,
      verificationUri: CHATGPT_DEVICE_VERIFICATION_URL,
      intervalSeconds: device.intervalSeconds,
      expiresInSeconds: CHATGPT_DEVICE_CODE_LIFETIME_SECONDS,
    })
    const authorization = yield* pollForAuthorization({
      fetch: input.fetch,
      deviceAuthId: device.deviceAuthId,
      userCode: device.userCode,
      intervalSeconds: device.intervalSeconds,
      deadline: started + CHATGPT_DEVICE_CODE_LIFETIME_SECONDS * 1000,
    })
    return yield* exchangeAuthorizationCode({
      fetch: input.fetch,
      authorizationCode: authorization.authorization_code,
      codeVerifier: authorization.code_verifier,
    })
  }).pipe(Effect.catch(unexpected))
}

function refreshChatGptCredential(input: CredentialProviderOAuthRefreshInput) {
  return Effect.gen(function* () {
    yield* requireChatGpt(input.providerId, input.fetch)
    const response = yield* post({
      fetch: input.fetch,
      url: CHATGPT_OAUTH_TOKEN_URL,
      step: "refresh",
      body: {
        kind: "json",
        values: {
          client_id: CHATGPT_OAUTH_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: input.credentials.refresh,
          scope: CHATGPT_OAUTH_REFRESH_SCOPE,
        },
      },
    })
    if (!response.ok) {
      yield* discard(response)
      return yield* response.status === 429
        ? refuse("rate_limited")
        : fail("refresh")
    }
    const tokens = yield* readJson(response, RefreshResponseSchema, "refresh")
    return yield* credentialsFrom({
      now: yield* Clock.currentTimeMillis,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token?.trim() || input.credentials.refresh,
      idToken: tokens.id_token,
      expiresInSeconds: tokens.expires_in,
      previousAccountId: input.credentials.accountId,
    })
  }).pipe(Effect.catch(unexpected))
}

export const openaiCredentialProviderRegistry = Provider.make({
  id: OPENAI_CREDENTIAL_PROVIDER_REGISTRY_ID,
  displayName: "OpenAI Credentials",
  description:
    "Signs in to ChatGPT with a device code and keeps that sign-in and your OpenAI API key in custody.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "credential_provider_registry",
      protocol: CredentialProviderRegistryProtocol.ref,
      providerId: OPENAI_CREDENTIAL_PROVIDER_REGISTRY_ID,
      displayName: "OpenAI Credentials",
      description:
        "Signs in to ChatGPT with a device code and keeps that sign-in and your OpenAI API key in custody.",
      providers: openaiCredentialProviders,
    },
  ],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed(openaiCredentialProviders),
    loginCredentialProviderOAuth: loginChatGptWithDeviceCode,
    refreshCredentialProviderOAuth: refreshChatGptCredential,
  })),
})

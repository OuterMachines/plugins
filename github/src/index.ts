import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import { CredentialProviderRegistryProtocol } from "@outer/services/protocols"
import {
  type CredentialProviderCheckInput,
  CredentialProviderCheckRefusal,
} from "@outer/services/provider-auth"
import { Effect, Schema } from "effect"
import { githubCommitIdentity } from "#github/commit-identity"
import {
  GITHUB_APP_ACCOUNT_KIND,
  GITHUB_APP_CONVERSION_URL,
  GITHUB_APP_INSTALLATIONS_URL,
  GITHUB_APP_TOKEN_URL,
  GITHUB_APP_USER_URL,
  loginGitHubApp,
  refreshGitHubApp,
} from "#github/github-app"

const GITHUB_MCP_URL = "https://api.githubcopilot.com/mcp/"
const GITHUB_USER_URL = "https://api.github.com/user"
const GITHUB_ACCOUNT_KIND = "github"
const GITHUB_ACCOUNTS_PROVIDER = "github-accounts"

const OUTER_AUTHOR_SETTING = "outerAuthor"

const GitHubSettingsSchema = Schema.Struct({
  outerAuthor: Schema.optional(Schema.Boolean),
})

const GitHubUserSchema = Schema.Struct({
  login: Schema.NonEmptyString,
  id: Schema.Int,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
})

const refused = (message: string) =>
  Effect.fail(new CredentialProviderCheckRefusal({ message }))

function checkGitHubToken(input: CredentialProviderCheckInput) {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        input.fetch(GITHUB_USER_URL, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${input.secret}`,
            "user-agent": "Outer",
          },
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }),
      catch: () =>
        new CredentialProviderCheckRefusal({
          message: "GitHub could not be reached to check the token.",
        }),
    })
    if (response.status === 401 || response.status === 403)
      return yield* refused("GitHub refused the token.")
    if (response.status !== 200)
      return yield* refused(
        `GitHub answered ${response.status} when the token was checked.`,
      )
    const user = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () =>
        new CredentialProviderCheckRefusal({
          message: "GitHub did not say whose token it is.",
        }),
    }).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(GitHubUserSchema)),
      ),
      Effect.catchTag("SchemaError", () =>
        refused("GitHub did not say whose token it is."),
      ),
    )
    const scopes = (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter((scope) => scope.length > 0)
    return {
      identity: user.login,
      scopes,
      commitIdentity: githubCommitIdentity(user),
    }
  })
}

export const githubAccounts = Provider.make({
  id: GITHUB_ACCOUNTS_PROVIDER,
  displayName: "GitHub accounts",
  description: "Checks a GitHub token and names its account.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [],
  ...CredentialProviderRegistryProtocol.provide(() => ({
    listCredentialProviders: () => Effect.succeed([]),
    checkCredential: checkGitHubToken,
    loginCredentialProviderOAuth: loginGitHubApp,
    refreshCredentialProviderOAuth: refreshGitHubApp,
  })),
})

export default definePlugin({
  id: "github",
  name: "GitHub",
  description:
    "Your GitHub accounts, GitHub's own tools from its hosted MCP server, and git, gh and GitHub's API for github.com repositories. The account's token is added at the proxy, so the agent never sees it.",
  tags: ["github", "git", "code"],
  image: "./assets/github.svg",
  accounts: {
    kinds: [
      {
        id: GITHUB_ACCOUNT_KIND,
        label: "GitHub token",
        description:
          "A token of your GitHub account, such as the one gh is signed in with. Outer keeps its own copy and adds it at the proxy, so agents never see it.",
        type: "token",
        instructions:
          "Run this in Terminal and paste the token it prints. It works while gh is signed in to github.com.",
        command: "gh auth token --hostname github.com",
        site: "github.com",
        family: "github",
      },
      {
        id: GITHUB_APP_ACCOUNT_KIND,
        label: "GitHub App",
        description:
          "A GitHub App of your own that your agents act as, so GitHub shows their pushes and pull requests as <name>[bot] instead of you, and it reaches only the repositories you install it on. Outer keeps its key on this computer and gives agents an hour's token at a time, at the proxy.",
        type: "oauth",
        refreshable: true,
        instructions:
          "Outer asks for the App's name, then opens GitHub to create it and to install it on the repositories your agents may use.",
        site: "github.com",
        family: "github",
      },
    ],
    covers: {
      all: "GitHub's tools; its token can push",
      without: [{ scope: "repo", says: "GitHub's tools only, can't push" }],
    },
    repositories: {
      host: "github.com",
      username: "x-access-token",
      push: "repo",
      outerAuthorSetting: OUTER_AUTHOR_SETTING,
    },
  },
  settings: {
    user: {
      schema: GitHubSettingsSchema,
      form: {
        fields: [
          {
            type: "switch",
            key: OUTER_AUTHOR_SETTING,
            scope: "space",
            label: "Outer is the author of Task commits",
            description:
              "On, Outer is the author and you are the committer. Off, you are both.",
            defaultValue: true,
          },
        ],
      },
    },
  },
  credentialOperationAdapters: [
    {
      adapterId: "outer.github.account-check.v1",
      httpRoutes: [
        {
          subjectProviderId: GITHUB_ACCOUNT_KIND,
          operation: "account.check",
          method: "GET",
          url: GITHUB_USER_URL,
          sessionAuthorization: "bearer",
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: GITHUB_ACCOUNTS_PROVIDER,
      subjectProviderIds: [GITHUB_ACCOUNT_KIND],
      operations: ["account.check"],
      timeoutMs: 30000,
    },
    {
      adapterId: "outer.github.app.v1",
      httpRoutes: [
        {
          subjectProviderId: GITHUB_APP_ACCOUNT_KIND,
          operation: "oauth.login",
          method: "POST",
          url: GITHUB_APP_CONVERSION_URL,
        },
        {
          subjectProviderId: GITHUB_APP_ACCOUNT_KIND,
          operation: "oauth.login",
          method: "GET",
          url: GITHUB_APP_USER_URL,
        },
        {
          subjectProviderId: GITHUB_APP_ACCOUNT_KIND,
          operation: "oauth.login",
          method: "GET",
          url: GITHUB_APP_INSTALLATIONS_URL,
          sessionAuthorization: "bearer",
        },
        {
          subjectProviderId: GITHUB_APP_ACCOUNT_KIND,
          operation: "oauth.login",
          method: "POST",
          url: GITHUB_APP_TOKEN_URL,
          sessionAuthorization: "bearer",
        },
        {
          subjectProviderId: GITHUB_APP_ACCOUNT_KIND,
          operation: "oauth.refresh",
          method: "POST",
          url: GITHUB_APP_TOKEN_URL,
          sessionAuthorization: "bearer",
        },
      ],
      targetKind: "credentialProviderRegistry",
      targetProviderId: GITHUB_ACCOUNTS_PROVIDER,
      subjectProviderIds: [GITHUB_APP_ACCOUNT_KIND],
      operations: ["oauth.login", "oauth.refresh"],
      timeoutMs: 900000,
    },
  ],
  remoteMcpServers: [
    { id: "github", name: "GitHub", url: GITHUB_MCP_URL, auth: "account" },
  ],
  providers: [githubAccounts],
})

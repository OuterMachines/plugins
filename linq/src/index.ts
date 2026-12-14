import type {
  PluginScopedSettingsDefinition,
  PluginSpaceSettings,
  PluginUserServiceRuntimeContext,
} from "@outer/authoring"
import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import type {
  PluginDeclareContext,
  SpaceDeclaration,
} from "@outer/gate/contracts/space-declaration"
import {
  AnswerInSchema,
  answerInField,
  frontInstructions,
} from "@outer/plugin-helpers/conversation-front"
import { Data, Effect, Option, Schema } from "effect"
import {
  LINQ_ACCOUNT_KIND,
  linqAccountAdapters,
  linqAccounts,
  linqAccountsDeclaration,
} from "#linq/accounts"
import { LinqAddressSettingsSchema, linqAddresses } from "#linq/addresses"
import { linqTriggerSurface } from "#linq/ingress"
import { managedChannelSentOutboundEnv } from "@outer/plugin-helpers/channels/sent-outbound"

const linqUserSettingsDefinition = {
  schema: Schema.Struct({
    ...LinqAddressSettingsSchema.fields,
    answerIn: Schema.optional(AnswerInSchema),
  }),
  form: {
    fields: [
      {
        type: "text",
        key: "apiUrl",
        label: "API URL",
        placeholder: "https://api.linqapp.com/api/partner",
        hidden: true,
      },
      {
        type: "text",
        key: "backendUrl",
        label: "Account URL",
        placeholder: "https://prod.zero-service.linqapp.com",
        hidden: true,
      },
      {
        type: "text",
        key: "relaySocketUrl",
        label: "Relay socket URL",
        placeholder:
          "wss://9r8ugjg4s0.execute-api.us-east-1.amazonaws.com/prod",
        hidden: true,
      },
      {
        type: "text",
        key: "relayUrl",
        label: "Relay URL",
        placeholder: "https://webhook.linqapp.com",
        hidden: true,
      },
      answerInField("Linq"),
    ],
  },
} satisfies PluginScopedSettingsDefinition

const TEXTING_INSTRUCTIONS = [
  "You are answering the person over text. Each text they send reaches you as a turn of this Task, and what you send with tools.tasks.sendMessage arrives on their phone as a text. Where this differs from the above, this holds.",
  "Write the way people text: short and plain, with no markdown, headings, tables or code blocks, since a text shows none of them. Split a long answer into a few short texts rather than one long one.",
  "A text can carry images and files: to send one, name it in tools.tasks.sendMessage's files, such as a screenshot one of your Tasks sent as {task, file}, even when that Task ran on another of the person's computers. To answer one of their texts in particular, give tools.tasks.sendMessage's replyTo its Channel message id, and to react to a text, use tools.tasks.react with that id.",
  "Over text the person sees neither your Tasks' threads nor the app's forms and cards. When one of your Tasks settles, text the person what they need to hear from it, briefly, and when a Task needs something only the person can answer, ask them here and pass their answer on with tools.tasks.update.",
].join("\n")

export function textingFrontInstructions(
  space: Pick<PluginDeclareContext, "spaceName" | "mainSpaceName">,
) {
  return [
    frontInstructions(space.spaceName, space.mainSpaceName),
    TEXTING_INSTRUCTIONS,
  ].join("\n\n")
}

export function linqListener(
  space: Pick<PluginDeclareContext, "spaceId" | "spaceName" | "mainSpaceName">,
) {
  const spaceId = space.spaceId
  return {
    key: "linq",
    title: "Texts",
    goal: {
      statement: "Answer the person's texts to this Space's Linq number.",
      details: JSON.stringify({
        instructions: textingFrontInstructions(space),
      }),
    },
    standing: true,
    wake: "each",
    executor: { kind: "program", saved: "linq", plugin: "linq" },
    triggers: [
      {
        key: "texts",
        source: {
          kind: "source",
          bundle: "linq",
          event: "message_turn",
          prefilter: { "sourceFacts.spaceId": spaceId },
        },
      },
    ],
  } satisfies SpaceDeclaration
}

export function linqReceiver() {
  return {
    key: "linq-receiver",
    title: "Texts receiver",
    goal: {
      statement:
        "Hold this Space's Linq relay on one of your computers and hand each text to the Texts Task.",
      details: null,
    },
    standing: true,
    receives: "linq",
    executor: { kind: "program", saved: "receiver", plugin: "linq" },
  } satisfies SpaceDeclaration
}

type LinqSpaceAccount = {
  readonly space: PluginSpaceSettings
  readonly accountId: string
}

function spaceAccounts(
  spaces: ReadonlyArray<PluginSpaceSettings>,
): ReadonlyArray<LinqSpaceAccount> {
  return spaces.flatMap((space) =>
    space.account === undefined || space.account === null
      ? []
      : [{ space, accountId: space.account.accountId }],
  )
}

class LinqAccountsUnreadable extends Data.TaggedError(
  "LinqAccountsUnreadable",
)<{
  readonly message: string
}> {}

function linqLines(runtime: PluginUserServiceRuntimeContext) {
  return Effect.gen(function* () {
    const used = spaceAccounts(runtime.spaces ?? [])
    const accounts = runtime.accounts
    if (accounts === undefined) return []
    const accountIds = [...new Set(used.map((entry) => entry.accountId))]
    const [held, unread] = yield* Effect.partition(
      accountIds,
      (accountId) =>
        Effect.tryPromise({
          try: () => accounts.secret({ accountId }),
          catch: (cause) =>
            `${accountId} (${cause instanceof Error ? cause.message : String(cause)})`,
        }).pipe(
          Effect.map((account) => ({
            accountId,
            phone: account.identity,
            key: account.secret,
            spaces: used
              .filter((entry) => entry.accountId === accountId)
              .map(({ space }) => ({
                spaceId: space.spaceId,
                spaceSlug: space.spaceSlug,
                spaceName: space.spaceName,
              })),
          })),
        ),
      { concurrency: "unbounded" },
    )
    if (unread.length > 0)
      return yield* new LinqAccountsUnreadable({
        message: `Linq could not read the Linq accounts its Spaces use: ${unread.join(", ")}.`,
      })
    return held
  })
}

const linqTransport = Provider.make({
  providerId: "linq-transport",
  scope: "user",
  capabilities: [
    {
      type: "managed_app_server",
      serverId: "com.outer.linq",
      appId: "com.outer.linq",
      name: "Linq",
      entry: "src/server.ts",
      scopes: [
        "channels.register",
        "channels.inbound.submit",
        "channels.outbound.subscribe",
        "channels.interactions.reply",
        "tools.provide",
      ],
      lifecycleScope: "user",
      activation: "onUserRuntimeStart",
    },
  ],
  async resolveConfig(runtime: PluginUserServiceRuntimeContext) {
    const lines = await Effect.runPromise(linqLines(runtime))
    if (lines.length === 0) return null
    const root = runtime.storage.userDataDir
    return {
      env: {
        OUTER_LINQ_LINES: JSON.stringify(lines),
        OUTER_LINQ_ADDRESSES: JSON.stringify(
          linqAddresses(
            Option.getOrElse(
              Schema.decodeUnknownOption(LinqAddressSettingsSchema)(
                runtime.userSettings ?? {},
              ),
              () => ({}),
            ),
          ),
        ),
        OUTER_LINQ_STATE_DIR: `${root}/state`,
        OUTER_LINQ_DOWNLOAD_DIR: `${root}/downloads`,
        ...managedChannelSentOutboundEnv(root),
      },
    }
  },
})

export default definePlugin({
  id: "linq",
  name: "Linq",
  description:
    "Text your agents from your phone. A Linq number answers your texts from each Space that has Linq on, with iMessage, RCS or SMS.",
  tags: ["apps", "bridge", "linq", "messaging", "imessage", "sms"],
  image: "./assets/linq.png",
  enabledByDefault: false,
  triggerSurface: linqTriggerSurface,
  declare: (space) => Effect.succeed([linqListener(space), linqReceiver()]),
  accounts: linqAccountsDeclaration,
  credentialOperationAdapters: linqAccountAdapters,
  setup: {
    label: "Add your Linq account",
    description:
      "Paste the API key of your Linq account and the phone you text from. Outer registers that phone with your Linq number.",
    account: LINQ_ACCOUNT_KIND,
  },
  settings: {
    user: {
      ...linqUserSettingsDefinition,
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "linq",
      },
    },
  },
  providers: [linqAccounts, linqTransport],
})

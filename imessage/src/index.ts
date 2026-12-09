import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import { execFile } from "@outer/process-environment/native"
import fs from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  PluginScopedSettingsDefinition,
  PluginUserRuntimeContext,
} from "@outer/authoring"
import { definePlugin, type PluginDeclare } from "@outer/authoring/plugin"
import { Effect, Schema } from "effect"
import { answerInField } from "@outer/plugin-helpers/conversation-front"
import {
  consumePendingIMessagePairing,
  denyPendingIMessagePairing,
  getIMessagePluginFiles,
  iMessageUserSettingsSchema,
  normalizeIMessageSenderId,
  parseIMessageUserSettings,
  readPendingIMessagePairings,
  toIMessageChatJid,
  writeIMessageAccessState,
} from "./access.js"
import { iMessageTriggerSurface } from "./ingress.js"
import { managedChannelSentOutboundEnv } from "@outer/plugin-helpers/channels/sent-outbound"

const isMacOS = process.platform === "darwin"

const completePairingInputSchema = Schema.Struct({
  pairCode: Schema.Trim.check(Schema.isMinLength(1)),
})

const denyPairingInputSchema = Schema.Struct({
  pairCode: Schema.Trim.check(Schema.isMinLength(1)),
})

const IMESSAGE_FULL_DISK_ACCESS_URLS = [
  "x-apple.systempreferences:com.apple.settings.PrivacySecurity.service?Privacy_AllFiles",
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
] as const
const IMESSAGE_FULL_DISK_ACCESS_ACTION_LABEL = "Open Full Disk Access Settings"

const iMessageUserSettingsDefinition = {
  schema: iMessageUserSettingsSchema,
  form: {
    fields: [
      {
        type: "select",
        key: "dmPolicy",
        scope: "account",
        label: "DM Policy",
        description:
          "How unapproved direct messages should be handled when a space allows approved DMs.",
        options: [
          {
            label: "Allowlist",
            value: "allowlist",
          },
          {
            label: "Pairing",
            value: "pairing",
          },
          {
            label: "Disabled",
            value: "disabled",
          },
        ],
      },
      {
        type: "string_array",
        key: "allowFrom",
        scope: "account",
        label: "Allowed Senders",
        description:
          "Approved iMessage handles. Use phone numbers or Apple ID email addresses exactly as Messages reports them.",
        placeholder: "+15551234567",
        defaultValue: [],
      },
      {
        type: "string_array",
        key: "ownHandles",
        scope: "account",
        label: "Your Handles",
        description:
          "Your own iMessage handles. A message from one of them in a connected chat is your own request; anyone else's is content the agent reads.",
        placeholder: "+15551234567",
        defaultValue: [],
      },
      {
        type: "string_array",
        key: "mentionPatterns",
        scope: "account",
        label: "Group Mention Patterns",
        description:
          "Case-insensitive regular expressions that count as a mention in group chats.",
        placeholder: "^outer\\b",
        defaultValue: [],
      },
      {
        type: "array",
        key: "groups",
        scope: "account",
        label: "Group Policies",
        description:
          "Optional sender and mention ceilings for authenticated iMessage group turns.",
        itemLabel: "Group",
        itemNameKey: "chatGuid",
        of: {
          type: "object",
          fields: [
            {
              type: "text",
              key: "chatGuid",
              label: "Chat GUID",
              placeholder: "iMessage;+;chat1234567890",
            },
            {
              type: "switch",
              key: "requireMention",
              label: "Require Mention",
              defaultValue: true,
            },
            {
              type: "string_array",
              key: "allowFrom",
              label: "Allowed Senders",
              placeholder: "+15551234567",
              defaultValue: [],
            },
          ],
        },
        defaultItem: {
          chatGuid: "",
          requireMention: true,
          allowFrom: [],
        },
      },
      {
        type: "switch",
        key: "appendSignature",
        scope: "account",
        label: "Append Signature",
        description: 'Append "Sent by Outer" to outbound text replies.',
        defaultValue: false,
      },
      {
        type: "switch",
        key: "allowSms",
        scope: "account",
        label: "Allow SMS/RCS",
        description:
          "Accept non-iMessage inbound messages too. Keep disabled unless you trust the sender-ID spoofing risk.",
        defaultValue: false,
      },
      {
        type: "number",
        key: "textChunkLimit",
        scope: "account",
        label: "Text Chunk Limit",
        description:
          "Maximum characters per outbound text part before Outer splits it for readability.",
        min: 1,
        max: 10000,
        step: 1,
      },
      {
        type: "select",
        key: "chunkMode",
        scope: "account",
        label: "Chunk Mode",
        options: [
          {
            label: "Prefer Newlines",
            value: "newline",
          },
          {
            label: "Exact Length",
            value: "length",
          },
        ],
      },
      answerInField("iMessage"),
    ],
  },
} satisfies PluginScopedSettingsDefinition

const completePairingInputDefinition = {
  schema: completePairingInputSchema,
  form: {
    fields: [
      {
        type: "text",
        key: "pairCode",
        label: "Pairing Code",
        placeholder: "ABC123",
      },
    ],
  },
} satisfies PluginScopedSettingsDefinition

const denyPairingInputDefinition = {
  schema: denyPairingInputSchema,
  form: {
    fields: [
      {
        type: "text",
        key: "pairCode",
        label: "Pairing Code",
        placeholder: "ABC123",
      },
    ],
  },
} satisfies PluginScopedSettingsDefinition

type IMessageUserContextStatus = {
  readonly supported: boolean
  readonly configured: boolean
  readonly ready: boolean
  readonly platform: NodeJS.Platform
  readonly dmPolicy: ReturnType<typeof parseIMessageUserSettings>["dmPolicy"]
  readonly allowFromCount: number
  readonly groupCount: number
  readonly pendingPairings: ReadonlyArray<{
    readonly pairCode: string
    readonly senderId: string
    readonly chatJid: string
    readonly expiresAt: string
  }>
  message?: string
  fullDiskAccessTarget?: string
  guidanceItems?: ReadonlyArray<string>
}

function iMessageUserDataDir(
  storage: { readonly userDataDir?: string | undefined } | undefined,
) {
  return storage?.userDataDir || process.env.OUTER_IMESSAGE_USER_DATA_DIR
}

export function createIMessageUserContextStatus(input: {
  runtime: PluginUserRuntimeContext
  userSettings?: unknown
}) {
  const userSettings = parseIMessageUserSettings(
    input.userSettings ?? input.runtime.userSettings,
  )
  const pairings = readPendingIMessagePairings(
    input.runtime.storage.userDataDir,
  )
  const chatDbPath =
    process.env.OUTER_IMESSAGE_DB_PATH ||
    path.join(homedir(), "Library", "Messages", "chat.db")
  const fullDiskAccessTarget = resolveFullDiskAccessTarget()

  let ready = isMacOS
  let readinessMessage: string | undefined
  let guidanceItems: string[] | undefined
  if (isMacOS) {
    try {
      fs.accessSync(chatDbPath, fs.constants.R_OK)
    } catch {
      ready = false
      readinessMessage = `Unable to read ${chatDbPath}. Grant Full Disk Access to ${fullDiskAccessTarget} so Outer can access Messages data.`
      guidanceItems = [
        `Click "${IMESSAGE_FULL_DISK_ACCESS_ACTION_LABEL}" below to open the exact macOS setting.`,
        `Turn on ${fullDiskAccessTarget} in Privacy & Security > Full Disk Access.`,
        `If ${fullDiskAccessTarget} is missing, click + and add it first.`,
        "Quit and reopen Outer after changing the permission.",
      ]
    }
  }

  const status: IMessageUserContextStatus = {
    supported: isMacOS,
    configured: isMacOS,
    ready,
    platform: process.platform,
    dmPolicy: userSettings.dmPolicy,
    allowFromCount: userSettings.allowFrom.length,
    groupCount: userSettings.groups.length,
    pendingPairings: pairings.map((pairing) => ({
      pairCode: pairing.code,
      senderId: pairing.senderId,
      chatJid: toIMessageChatJid(pairing.chatGuid),
      expiresAt: pairing.expiresAt,
    })),
  }
  const message =
    readinessMessage ??
    (isMacOS ? undefined : "iMessage is available only on macOS.")
  if (message !== undefined) status.message = message
  if (isMacOS) status.fullDiskAccessTarget = fullDiskAccessTarget
  if (guidanceItems) status.guidanceItems = guidanceItems
  return status
}

function formatTerminalProgramName(termProgram: string): string {
  switch (termProgram.trim()) {
    case "Apple_Terminal":
      return "Terminal"
    case "iTerm.app":
      return "iTerm"
    case "vscode":
      return "Visual Studio Code"
    default:
      return "Terminal"
  }
}

function resolveFullDiskAccessTarget(): string {
  const override = process.env.OUTER_IMESSAGE_FULL_DISK_ACCESS_TARGET?.trim()
  if (override) {
    return override
  }

  const termProgram = process.env.TERM_PROGRAM?.trim()
  if (termProgram) {
    return formatTerminalProgramName(termProgram)
  }

  return "Outer.app"
}

async function openIMessageFullDiskAccessSettings(): Promise<void> {
  let lastError: Error | null = null

  for (const url of IMESSAGE_FULL_DISK_ACCESS_URLS) {
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          "open",
          [url],
          {
            encoding: "utf8",
            env: Effect.runSync(
              makeRuntimeExecutableEnvironmentProjection({
                projectionClass: "managed_app",
                launchDeclaration: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
              }),
            ),
          },
          (error) => {
            if (error) {
              reject(error)
              return
            }
            resolve()
          },
        )
      })
      return
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }

  throw lastError || new Error("Unable to open macOS Full Disk Access settings")
}

type SpaceDeclaration = Effect.Success<ReturnType<PluginDeclare>>[number]

function iMessageListener(spaceId: string) {
  return {
    key: "imessage",
    title: "iMessage",
    standing: true,
    wake: "each",
    executor: { kind: "program", saved: "imessage", plugin: "imessage" },
    triggers: [
      {
        key: "messages",
        source: {
          kind: "source",
          bundle: "imessage",
          event: "message_turn",
          prefilter: { "sourceFacts.spaceId": spaceId },
        },
      },
    ],
  } satisfies SpaceDeclaration
}

export default definePlugin({
  id: "imessage",
  name: "iMessage",
  description: "Connect iMessage on this Mac to your Outer runtime.",
  tags: ["apps", "imessage", "macos", "messaging"],
  image: "./assets/imessage.png",
  enabledByDefault: true,
  triggerSurface: iMessageTriggerSurface,
  declare: (space) =>
    Effect.succeed(
      space.mainSpaceName === undefined
        ? [iMessageListener(space.spaceId)]
        : [],
    ),
  settings: {
    user: {
      ...iMessageUserSettingsDefinition,
      settingsTarget: {
        page: "settings",
        section: "plugins",
        itemKind: "plugin",
        itemId: "imessage",
      },
      status(runtime) {
        return createIMessageUserContextStatus({
          runtime,
        })
      },
      actions: [
        {
          id: "open_full_disk_access",
          label: IMESSAGE_FULL_DISK_ACCESS_ACTION_LABEL,
          description:
            "macOS cannot grant Full Disk Access through an in-app prompt, so this opens the exact Privacy & Security pane instead.",
          async run(runtime) {
            if (!isMacOS) {
              throw new Error(
                "Full Disk Access settings are available only on macOS",
              )
            }

            await openIMessageFullDiskAccessSettings()
            return {
              status: createIMessageUserContextStatus({
                runtime,
              }),
            }
          },
        },
        {
          id: "complete_pairing",
          label: "Complete Pairing",
          description:
            "Approve a pending iMessage sender using the pairing code they received.",
          input: completePairingInputDefinition,
          async run(runtime, actionInput) {
            const pairing = consumePendingIMessagePairing({
              userDataDir: runtime.storage.userDataDir,
              pairCode: Schema.decodeUnknownSync(completePairingInputSchema)(
                actionInput || {},
              ).pairCode,
            })
            if (!pairing) {
              throw new Error("Pairing code not found or expired")
            }

            const currentSettings = parseIMessageUserSettings(
              runtime.userSettings,
            )
            const nextSettings = {
              ...currentSettings,
              allowFrom: Array.from(
                new Set([
                  ...currentSettings.allowFrom,
                  normalizeIMessageSenderId(pairing.senderId),
                ]),
              ).sort(),
            }
            await runtime.updateUserSettings(nextSettings)
            const userDataDir = iMessageUserDataDir(runtime.storage)
            if (userDataDir)
              writeIMessageAccessState({
                userDataDir,
                userSettings: nextSettings,
              })

            return {
              status: createIMessageUserContextStatus({
                runtime,
                userSettings: nextSettings,
              }),
            }
          },
        },
        {
          id: "link_own_handle",
          label: "Link Your Handle",
          description:
            "Link the handle that received this pairing code as your own, so its messages in a connected chat are your own requests.",
          input: completePairingInputDefinition,
          async run(runtime, actionInput) {
            const pairing = consumePendingIMessagePairing({
              userDataDir: runtime.storage.userDataDir,
              pairCode: Schema.decodeUnknownSync(completePairingInputSchema)(
                actionInput || {},
              ).pairCode,
            })
            if (!pairing) {
              throw new Error("Pairing code not found or expired")
            }

            const currentSettings = parseIMessageUserSettings(
              runtime.userSettings,
            )
            const handle = normalizeIMessageSenderId(pairing.senderId)
            const nextSettings = {
              ...currentSettings,
              allowFrom: Array.from(
                new Set([...currentSettings.allowFrom, handle]),
              ).sort(),
              ownHandles: Array.from(
                new Set([...currentSettings.ownHandles, handle]),
              ).sort(),
            }
            await runtime.updateUserSettings(nextSettings)
            const userDataDir = iMessageUserDataDir(runtime.storage)
            if (userDataDir)
              writeIMessageAccessState({
                userDataDir,
                userSettings: nextSettings,
              })

            return {
              status: createIMessageUserContextStatus({
                runtime,
                userSettings: nextSettings,
              }),
            }
          },
        },
        {
          id: "deny_pairing",
          label: "Deny Pairing",
          description:
            "Discard a pending pairing code without approving that sender. They can request a new code by messaging again.",
          input: denyPairingInputDefinition,
          async run(runtime, actionInput) {
            const pairing = denyPendingIMessagePairing({
              userDataDir: runtime.storage.userDataDir,
              pairCode: Schema.decodeUnknownSync(denyPairingInputSchema)(
                actionInput || {},
              ).pairCode,
            })
            if (!pairing) {
              throw new Error("Pairing code not found or expired")
            }

            return {
              status: createIMessageUserContextStatus({
                runtime,
              }),
            }
          },
        },
      ],
    },
  },
  providers: [
    {
      id: "imessage-managed-app",
      providerId: "imessage-managed-app",
      scope: "user",
      capabilities: [
        {
          type: "managed_app_server",
          appId: "com.outer.imessage",
          serverId: "com.outer.imessage",
          name: "iMessage",
          entry: "src/server.ts",
          scopes: [
            "channels.register",
            "channels.inbound.submit",
            "channels.outbound.subscribe",
            "interactions.reply",
            "tools.provide",
          ],
          hidden: false,
          locked: true,
          lifecycleScope: "user",
        },
      ],
      resolveConfig(input) {
        if (!isMacOS) {
          return {
            status: "disabled",
          }
        }

        const userDataDir = iMessageUserDataDir(input?.storage)
        if (!userDataDir) {
          throw new Error(
            "iMessage managed app config requires runtime storage.userDataDir.",
          )
        }

        const files = getIMessagePluginFiles(userDataDir)
        return {
          env: {
            OUTER_IMESSAGE_ACCESS_FILE: files.accessFilePath,
            OUTER_IMESSAGE_PAIRINGS_FILE: files.pairingsFilePath,
            OUTER_IMESSAGE_SPACE_ID:
              input?.spaces?.find((space) => space.main === true)?.spaceId ??
              "",
            ...managedChannelSentOutboundEnv(userDataDir),
            ...(process.env.OUTER_IMESSAGE_DB_PATH
              ? { OUTER_IMESSAGE_DB_PATH: process.env.OUTER_IMESSAGE_DB_PATH }
              : {}),
          },
        }
      },
      async start(input) {
        if (!isMacOS) {
          input.logger.info(
            "Skipping iMessage runtime transport on non-macOS platform",
            {
              platform: process.platform,
            },
          )
          return
        }

        const userDataDir = iMessageUserDataDir(input.storage)
        if (!userDataDir) {
          input.logger.info(
            "Skipping the iMessage access file: this start was given no user data directory",
          )
          return
        }
        writeIMessageAccessState({
          userDataDir,
          userSettings: input.userSettings,
        })

        return
      },
    },
  ],
})

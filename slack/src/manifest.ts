const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "assistant:write",
  "canvases:read",
  "canvases:write",
  "channels:history",
  "channels:join",
  "channels:read",
  "chat:write",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "reactions:write",
  "users:read",
] as const

const SLACK_USER_SCOPES = [
  "canvases:read",
  "canvases:write",
  "channels:history",
  "channels:read",
  "channels:write",
  "chat:write",
  "emoji:read",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "groups:write",
  "im:history",
  "im:read",
  "im:write",
  "lists:read",
  "lists:write",
  "mpim:history",
  "mpim:read",
  "mpim:write",
  "reactions:read",
  "reactions:write",
  "search:read.files",
  "search:read.im",
  "search:read.mpim",
  "search:read.private",
  "search:read.public",
  "search:read.users",
  "users:read",
  "users:read.email",
] as const

const SLACK_BOT_EVENTS = [
  "app_mention",
  "message.channels",
  "message.groups",
  "message.im",
] as const

export const SLACK_MCP_URL = "https://mcp.slack.com/mcp"
const MCP_OAUTH_CALLBACK_PATH = "/gateway/v1/mcp-oauth/callback"
const LOOPBACK_NAMES = ["localhost", "127.0.0.1"] as const

const SLACK_APP_NAME = "Outer"
const SLACK_DEFAULT_DESCRIPTION = "Your Outer assistant in Slack."
const SLACK_DESCRIPTION_LIMIT = 140
const SLACK_BOT_NAME_LIMIT = 80

type SlackAppSpace = {
  readonly spaceName: string
  readonly spaceSlug: string
  readonly spaceDescription: string | null
}

function slackHandle(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
}

function slackBotName(space: SlackAppSpace | undefined): string {
  if (space === undefined) return slackHandle(SLACK_APP_NAME)
  const bot = slackHandle(space.spaceName) || slackHandle(space.spaceSlug)
  const place = slackHandle(space.spaceSlug)
  const named = [
    slackHandle(SLACK_APP_NAME),
    bot,
    place !== bot && place !== slackHandle(SLACK_APP_NAME) ? place : "",
  ]
  return named
    .filter((part) => part.length > 0)
    .join("-")
    .slice(0, SLACK_BOT_NAME_LIMIT)
}

function slackDescription(space: SlackAppSpace | undefined): string {
  const description = space?.spaceDescription?.trim() ?? ""
  if (description.length === 0) return SLACK_DEFAULT_DESCRIPTION
  return description.length <= SLACK_DESCRIPTION_LIMIT
    ? description
    : `${description.slice(0, SLACK_DESCRIPTION_LIMIT - 1).trimEnd()}…`
}

function slackRedirectUrls(gatewayUrl: string | undefined): string[] {
  if (gatewayUrl === undefined || !URL.canParse(gatewayUrl)) return []
  const gateway = new URL(gatewayUrl)
  const hosts = LOOPBACK_NAMES.some((name) => name === gateway.hostname)
    ? LOOPBACK_NAMES
    : [gateway.hostname]
  return hosts.map((host) => {
    const url = new URL(MCP_OAUTH_CALLBACK_PATH, gateway)
    url.hostname = host
    return url.toString()
  })
}

function slackAppManifest(
  space: SlackAppSpace | undefined,
  gatewayUrl?: string,
) {
  const description = slackDescription(space)
  const redirectUrls = slackRedirectUrls(gatewayUrl)
  return {
    display_information: {
      name: SLACK_APP_NAME,
      description,
    },
    features: {
      assistant_view: {
        assistant_description: description,
      },
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: { display_name: slackBotName(space), always_online: true },
    },
    oauth_config: {
      ...(redirectUrls.length === 0 ? {} : { redirect_urls: redirectUrls }),
      scopes: { bot: [...SLACK_BOT_SCOPES], user: [...SLACK_USER_SCOPES] },
    },
    settings: {
      event_subscriptions: { bot_events: [...SLACK_BOT_EVENTS] },
      interactivity: { is_enabled: true },
      is_mcp_enabled: true,
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  }
}

export function slackCreateAppUrl(
  space?: SlackAppSpace,
  gatewayUrl?: string,
): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(
    JSON.stringify(slackAppManifest(space, gatewayUrl)),
  )}`
}

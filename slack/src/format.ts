const SLACK_MESSAGE_TEXT_LIMIT = 3_900

function escapeSlackText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function inlineMarkdownToMrkdwn(text: string): string {
  const pieces = text.split(/(`[^`\n]+`)/g)
  return pieces
    .map((piece, index) => {
      if (index % 2 === 1) return piece
      const links: Array<string> = []
      const withoutLinks = piece.replace(
        /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
        (_match, label: string, url: string) => {
          links.push(`<${url}|${escapeSlackText(label).replace(/\|/g, "¦")}>`)
          return `\uE000${links.length - 1}\uE000`
        },
      )
      return escapeSlackText(withoutLinks)
        .replace(/\*\*\*([^*\n]+)\*\*\*/g, "*_$1_*")
        .replace(/\*\*([^*\n]+)\*\*/g, "\uE001$1\uE001")
        .replace(/__([^_\n]+)__/g, "\uE001$1\uE001")
        .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?=[^*\w]|$)/g, "$1_$2_")
        .replace(/~~([^~\n]+)~~/g, "~$1~")
        .replace(/\uE001/g, "*")
        .replace(/\uE000(\d+)\uE000/g, (_match, index: string) => {
          return links[Number(index)] ?? ""
        })
    })
    .join("")
}

export function markdownToSlackMrkdwn(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  const out: Array<string> = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      out.push("```")
      continue
    }
    if (inFence) {
      out.push(escapeSlackText(line))
      continue
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)
    if (heading) {
      out.push(`*${inlineMarkdownToMrkdwn(heading[1] ?? "")}*`)
      continue
    }
    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (bullet) {
      out.push(`${bullet[1] ?? ""}• ${inlineMarkdownToMrkdwn(bullet[2] ?? "")}`)
      continue
    }
    out.push(inlineMarkdownToMrkdwn(line))
  }
  return out.join("\n")
}

export function slackTextToPlain(input: {
  readonly text: string
  readonly botUserId: string
  readonly userNames: ReadonlyMap<string, string>
}): string {
  return input.text
    .replace(new RegExp(`<@${input.botUserId}(?:\\|[^>]*)?>`, "g"), "")
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_match, id: string, label) =>
      label ? `@${label}` : `@${input.userNames.get(id) ?? id}`,
    )
    .replace(/<#([A-Z0-9]+)\|([^>]*)>/g, (_match, id: string, name: string) =>
      name ? `#${name}` : `#${id}`,
    )
    .replace(/<#([A-Z0-9]+)>/g, (_match, id: string) => `#${id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, "$1")
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, (_match, url, label) =>
      label === url ? url : `${label} (${url})`,
    )
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim()
}

export function slackMentionedUserIds(text: string): ReadonlyArray<string> {
  return Array.from(
    text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g),
    (match) => match[1] ?? "",
  ).filter((id) => id.length > 0)
}

export function chunkSlackOutboundText(
  text: string,
  limit = SLACK_MESSAGE_TEXT_LIMIT,
): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  const chunks: string[] = []
  let remaining = normalized
  while (remaining.length > limit) {
    const candidates = [
      remaining.lastIndexOf("\n\n", limit),
      remaining.lastIndexOf("\n", limit),
      remaining.lastIndexOf(" ", limit),
    ].filter((index) => index > Math.floor(limit * 0.5))
    const splitAt = candidates.length > 0 ? Math.max(...candidates) : limit
    chunks.push(remaining.slice(0, splitAt).trimEnd())
    remaining = remaining.slice(splitAt).trimStart()
  }
  if (remaining) {
    chunks.push(remaining)
  }
  return chunks
}

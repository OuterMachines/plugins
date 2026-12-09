import path from "node:path"

export type DiscordAttachmentKind = "audio" | "image" | "video" | "document"

export type DiscordInboundAttachmentPayload = {
  id: string
  kind: DiscordAttachmentKind
  placeholder: string
  fileName?: string
  contentType?: string
  sizeBytes?: number
  path?: string
}

function serviceFromMimeType(mimeType?: string): string {
  const normalized = mimeType?.toLowerCase() || ""
  if (normalized.includes("ogg")) return "ogg"
  if (normalized.includes("mpeg") || normalized.includes("mp3")) return "mp3"
  if (normalized.includes("mp4")) return "mp4"
  if (normalized.includes("wav")) return "wav"
  if (normalized.includes("webm")) return "webm"
  if (normalized.includes("jpeg") || normalized.includes("jpg")) return "jpg"
  if (normalized.includes("png")) return "png"
  if (normalized.includes("gif")) return "gif"
  if (normalized.includes("pdf")) return "pdf"
  if (normalized.includes("plain")) return "txt"
  return "bin"
}

function sanitizeDiscordAttachmentFileName(value: string): string {
  const basename = path.basename(value.trim() || "attachment")
  const sanitized = Array.from(basename, (char) => {
    const code = char.charCodeAt(0)
    return code <= 31 || code === 127 || '\\/:*?"<>|'.includes(char)
      ? "_"
      : char
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
  return sanitized || "attachment"
}

export function inferDiscordAttachmentKind(input: {
  contentType?: string
  fileName?: string
}): DiscordAttachmentKind {
  const contentType = input.contentType?.toLowerCase() || ""
  if (contentType.startsWith("image/")) {
    return "image"
  }
  if (contentType.startsWith("audio/")) {
    return "audio"
  }
  if (contentType.startsWith("video/")) {
    return "video"
  }

  const service = path.extname(input.fileName || "").toLowerCase()
  if ([".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(service)) {
    return "image"
  }
  if ([".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"].includes(service)) {
    return "audio"
  }
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(service)) {
    return "video"
  }

  return "document"
}

export function buildDiscordAttachmentPlaceholder(input: {
  kind: DiscordAttachmentKind
  fileName?: string
}): string {
  if (input.kind === "image") return "[Image]"
  if (input.kind === "audio") return "[Audio]"
  if (input.kind === "video") return "[Video]"
  return input.fileName?.trim()
    ? `[Document: ${input.fileName.trim()}]`
    : "[Document]"
}

export function buildDiscordInboundMessageContent(input: {
  text: string
  attachments?: ReadonlyArray<
    Pick<DiscordInboundAttachmentPayload, "placeholder">
  >
}): string {
  const text = input.text.trim()
  if (text) {
    return text
  }

  const placeholders = (input.attachments || [])
    .map((attachment) => attachment.placeholder.trim())
    .filter(Boolean)
  if (placeholders.length > 0) {
    return placeholders.join("\n")
  }

  return ""
}

export function buildDiscordAttachmentStorageName(input: {
  messageId: string
  index: number
  fileName?: string
  contentType?: string
}): string {
  const safeName = sanitizeDiscordAttachmentFileName(
    input.fileName?.trim() ||
      `${input.messageId}-${input.index}.${serviceFromMimeType(input.contentType)}`,
  )
  return `${sanitizeDiscordAttachmentFileName(input.messageId)}-${input.index}-${safeName}`
}

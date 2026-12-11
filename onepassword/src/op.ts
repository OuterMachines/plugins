import { makeExplicitProcessEnvironment } from "@outer/process-environment/host"
import { spawn } from "@outer/process-environment/native"
import type {
  PasswordSourceKind,
  RuntimePasswordSourceEntry,
  RuntimePasswordSourceOpenInput,
  RuntimePasswordSourceOpenResult,
  RuntimePasswordSourceSaveInput,
  RuntimePasswordSourceSaveResult,
  RuntimePasswordSourceStatusResult,
} from "@outer/services/password-source"
import { Effect, Option, Predicate, Schema, type Types } from "effect"
import {
  configuredVaults,
  configuredWriteVault,
  splitCsv,
  type OnePasswordSettings,
} from "#onepassword/settings"

const OP_TIMEOUT_MS = 30_000
const OP_MAX_STDOUT_BYTES = 16 * 1024 * 1024
const OP_MAX_STDERR_BYTES = 256 * 1024

const ALLOWED_OP_BINARIES = new Set([
  "op",
  "/usr/local/bin/op",
  "/opt/homebrew/bin/op",
  "/usr/bin/op",
])

const resolveOpBinary = (configured: string): string => {
  const trimmed = configured.trim()
  if (trimmed.length === 0) return "op"
  if (!ALLOWED_OP_BINARIES.has(trimmed)) {
    throw new Error(
      "Custom 1Password CLI paths are not permitted; install op on PATH or in a standard system location.",
    )
  }
  return trimmed
}

const opProcessEnvironment = () => {
  const entries: Array<readonly [string, string]> = []
  for (const [key, value] of Object.entries(process.env)) {
    if (!Predicate.isString(value)) continue
    if (
      key === "PATH" ||
      key === "HOME" ||
      key === "USER" ||
      key === "LOGNAME" ||
      key === "SHELL" ||
      key === "TMPDIR" ||
      key === "LANG" ||
      key === "LC_ALL" ||
      key === "TERM" ||
      key.startsWith("XDG_") ||
      key.startsWith("OP_")
    )
      entries.push([key, value])
  }
  return Effect.runSync(
    makeExplicitProcessEnvironment({
      purpose: "onepassword-cli",
      environment: Object.fromEntries(entries),
    }),
  )
}

type OpCommandResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false
      readonly notInstalled: boolean
      readonly locked: boolean
      readonly message: string
    }

type ParsedOpError = {
  readonly notInstalled: boolean
  readonly message: string
}

const OpProcessErrorSchema = Schema.Struct({
  code: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})

const isLockedMessage = (message: string) =>
  /not\s+(?:currently\s+)?signed\s+in|sign\s*in|locked|biometric|touch\s+id|authorization|session\s+expired|account\s+is\s+not/iu.test(
    message,
  )

const errorMessage = (cause: unknown): ParsedOpError => {
  const decoded = Schema.decodeUnknownOption(OpProcessErrorSchema)(cause)
  if (Option.isSome(decoded)) {
    if (decoded.value.code === "ENOENT")
      return {
        notInstalled: true,
        message: "The 1Password CLI (op) is not installed on this computer.",
      }
    const stderr = decoded.value.stderr?.trim() ?? ""
    const message = decoded.value.message?.trim() ?? ""
    return {
      notInstalled: false,
      message: stderr || message || "1Password CLI failed.",
    }
  }
  return { notInstalled: false, message: String(cause) }
}

async function runOp(
  settings: OnePasswordSettings,
  args: ReadonlyArray<string>,
  stdinText?: string,
): Promise<OpCommandResult> {
  let binary: string
  try {
    binary = resolveOpBinary(settings.opPath)
  } catch (cause) {
    return {
      ok: false,
      notInstalled: false,
      locked: false,
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  const account = settings.account.trim()
  const fullArgs =
    account.length > 0 ? ["--account", account, ...args] : [...args]
  return await new Promise<OpCommandResult>((resolve) => {
    const child = spawn(binary, fullArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: opProcessEnvironment(),
    })
    let stdout = ""
    let stderr = ""
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      resolve({
        ok: false,
        notInstalled: false,
        locked: false,
        message: "1Password CLI timed out.",
      })
    }, OP_TIMEOUT_MS)
    const finish = (result: OpCommandResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, "utf8")
      if (stdoutBytes > OP_MAX_STDOUT_BYTES) {
        child.kill("SIGKILL")
        finish({
          ok: false,
          notInstalled: false,
          locked: false,
          message: "1Password CLI output exceeded the size limit.",
        })
        return
      }
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk, "utf8")
      if (stderrBytes > OP_MAX_STDERR_BYTES) {
        child.kill("SIGKILL")
        finish({
          ok: false,
          notInstalled: false,
          locked: false,
          message: "1Password CLI error output exceeded the size limit.",
        })
        return
      }
      stderr += chunk
    })
    child.on("error", (cause) => {
      const parsed = errorMessage(cause)
      finish({
        ok: false,
        notInstalled: parsed.notInstalled,
        locked: !parsed.notInstalled && isLockedMessage(parsed.message),
        message: parsed.message,
      })
    })
    child.on("close", (code) => {
      if (code === 0) {
        finish({ ok: true, stdout })
      } else {
        const message =
          stderr.trim() || `1Password CLI exited with code ${String(code)}.`
        finish({
          ok: false,
          notInstalled: false,
          locked: isLockedMessage(message),
          message,
        })
      }
    })
    if (stdinText === undefined) child.stdin.end()
    else child.stdin.end(stdinText, "utf8")
  })
}

const OpUrlRecordSchema = Schema.Struct({
  href: Schema.optional(Schema.String),
  primary: Schema.optional(Schema.Boolean),
})

const OpListFieldSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  purpose: Schema.optional(Schema.String),
})

const OpListItemSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  category: Schema.optional(Schema.String),
  vault: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
    }),
  ),
  urls: Schema.optional(Schema.Array(OpUrlRecordSchema)),
  additional_information: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  fields: Schema.optional(Schema.Array(OpListFieldSchema)),
})
type OpListItem = Schema.Schema.Type<typeof OpListItemSchema>

const OpFullFieldSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  purpose: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
  totp: Schema.optional(Schema.String),
})

const OpFullItemSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  category: Schema.optional(Schema.String),
  vault: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
    }),
  ),
  urls: Schema.optional(Schema.Array(OpUrlRecordSchema)),
  additional_information: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  fields: Schema.optional(Schema.Array(OpFullFieldSchema)),
})

const decodeOpItemList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(OpListItemSchema)),
)
const decodeOpListItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpListItemSchema),
)
const decodeOpFullItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpFullItemSchema),
)

const normalizeFieldName = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")

const extractSiteFromUrl = (raw: string): string | null => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    const host = parsed.hostname.trim().toLowerCase()
    return host.length > 0 ? host : null
  } catch {
    return null
  }
}

const siteOfItem = (item: OpListItem): string | null => {
  const urls = item.urls ?? []
  const ordered = [
    ...urls.filter((entry) => entry.primary === true),
    ...urls.filter((entry) => entry.primary !== true),
  ]
  for (const entry of ordered) {
    if (entry.href === undefined) continue
    const site = extractSiteFromUrl(entry.href)
    if (site !== null) return site
  }
  return null
}

const kindOfItem = (item: OpListItem): PasswordSourceKind => {
  const tags = (item.tags ?? []).map((tag) => tag.trim().toLowerCase())
  if (tags.includes("aws_sigv4") || tags.includes("aws-sigv4"))
    return "aws_sigv4"
  const category = (item.category ?? "").trim().toUpperCase()
  if (category === "API_CREDENTIAL" || category === "PASSWORD") return "token"
  return "login"
}

const fieldNamesOfItem = (item: OpListItem): ReadonlyArray<string> => {
  const names = new Set<string>()
  const tags = (item.tags ?? []).map((tag) => tag.trim().toLowerCase())
  if (
    tags.includes("totp") ||
    tags.includes("otp") ||
    tags.includes("one_time_code")
  )
    names.add("one_time_code")
  for (const field of item.fields ?? []) {
    if (field.type === "OTP") {
      names.add("one_time_code")
      continue
    }
    if (field.purpose === "USERNAME" || field.purpose === "PASSWORD") continue
    const normalized = normalizeFieldName(field.label ?? field.id ?? "")
    if (
      normalized.length > 0 &&
      normalized !== "username" &&
      normalized !== "password" &&
      normalized !== "notesplain" &&
      normalized !== "notes"
    )
      names.add(normalized)
  }
  return [...names].sort()
}

export async function onePasswordStatus(
  settings: OnePasswordSettings,
): Promise<RuntimePasswordSourceStatusResult> {
  const vaults = configuredVaults(settings)
  const writeVault = configuredWriteVault(settings)
  if (vaults.length === 0)
    return {
      status: "unavailable",
      writable: false,
      reason:
        "Configure at least one 1Password vault in this Space's 1Password settings.",
    }
  const result = await runOp(settings, ["whoami", "--format", "json"])
  if (!result.ok) {
    const status: Types.Mutable<RuntimePasswordSourceStatusResult> = {
      status: result.locked ? "locked" : "unavailable",
      writable: false,
      reason: result.message,
    }
    if (writeVault !== undefined) status.vault = writeVault
    return status
  }
  const status: Types.Mutable<RuntimePasswordSourceStatusResult> = {
    status: "ready",
    writable: settings.allowWrite && writeVault !== undefined,
  }
  if (writeVault !== undefined) status.vault = writeVault
  return status
}

export async function onePasswordList(
  settings: OnePasswordSettings,
): Promise<ReadonlyArray<RuntimePasswordSourceEntry>> {
  const vaults = configuredVaults(settings)
  if (vaults.length === 0) return []
  const tags = splitCsv(settings.tags)
  const entries: Array<RuntimePasswordSourceEntry> = []
  const seen = new Set<string>()
  for (const vault of vaults) {
    const args = ["item", "list", "--vault", vault, "--format", "json"]
    if (tags.length > 0) args.push("--tags", tags.join(","))
    const result = await runOp(settings, args)
    if (!result.ok) throw new Error(result.message)
    const parsed = decodeOpItemList(result.stdout.trim() || "[]")
    if (Option.isNone(parsed))
      throw new Error("Could not parse 1Password item list JSON.")
    for (const raw of parsed.value) {
      if (raw.id === undefined || raw.id.trim().length === 0) continue
      if (seen.has(raw.id)) continue
      seen.add(raw.id)
      const site = siteOfItem(raw)
      if (site === null) continue
      const username =
        raw.additional_information !== undefined &&
        raw.additional_information.trim().length > 0
          ? raw.additional_information.trim()
          : raw.title !== undefined && raw.title.trim().length > 0
            ? raw.title.trim()
            : raw.id
      const fields = fieldNamesOfItem(raw)
      const vaultName = raw.vault?.name?.trim() || vault
      const entry: Types.Mutable<RuntimePasswordSourceEntry> = {
        externalId: raw.id,
        site,
        username,
        kind: kindOfItem(raw),
        vault: vaultName,
      }
      if (fields.length > 0) entry.fields = fields
      if (settings.requireApproval) entry.requireApproval = true
      entries.push(entry)
    }
  }
  return entries
}

export async function onePasswordOpen(
  settings: OnePasswordSettings,
  input: RuntimePasswordSourceOpenInput,
): Promise<RuntimePasswordSourceOpenResult> {
  const vaults = configuredVaults(settings)
  if (vaults.length === 0) {
    throw new Error(
      "Configure at least one 1Password vault in this Space's settings before opening items.",
    )
  }
  const externalId = input.externalId.trim()
  if (externalId.length === 0 || externalId.startsWith("-")) {
    throw new Error("Invalid 1Password item identifier.")
  }
  const result = await runOp(settings, [
    "item",
    "get",
    "--format",
    "json",
    "--",
    externalId,
  ])
  if (!result.ok) throw new Error(result.message)
  const decoded = decodeOpFullItem(result.stdout)
  if (Option.isNone(decoded))
    throw new Error("Could not parse 1Password item JSON.")
  const itemVaultId = decoded.value.vault?.id?.trim() ?? ""
  const itemVaultName = decoded.value.vault?.name?.trim() ?? ""
  const allowedVaults = new Set(vaults.map((vault) => vault.toLowerCase()))
  const inAllowedVault =
    (itemVaultId.length > 0 && allowedVaults.has(itemVaultId.toLowerCase())) ||
    (itemVaultName.length > 0 && allowedVaults.has(itemVaultName.toLowerCase()))
  if (!inAllowedVault) {
    throw new Error(
      "This 1Password item is not in any vault configured for this Space.",
    )
  }
  const configuredTags = splitCsv(settings.tags)
  if (configuredTags.length > 0) {
    const allowedTags = new Set(configuredTags.map((tag) => tag.toLowerCase()))
    const itemTags = decoded.value.tags ?? []
    if (!itemTags.some((tag) => allowedTags.has(tag.toLowerCase()))) {
      throw new Error(
        "This 1Password item does not match the tag filter configured for this Space.",
      )
    }
  }
  const fields = decoded.value.fields ?? []
  const secretField =
    fields.find((field) => field.purpose === "PASSWORD") ??
    fields.find(
      (field) =>
        normalizeFieldName(field.label ?? field.id ?? "") ===
        "secret_access_key",
    ) ??
    fields.find(
      (field) =>
        normalizeFieldName(field.label ?? field.id ?? "") === "credential" ||
        normalizeFieldName(field.label ?? field.id ?? "") === "password" ||
        normalizeFieldName(field.label ?? field.id ?? "") === "token",
    ) ??
    fields.find((field) => field.type === "CONCEALED")
  const secret = secretField?.value
  if (secret === undefined || secret.length === 0)
    throw new Error("This 1Password item has no password or secret value.")
  const wanted = new Set(input.fields ?? [])
  const fieldPairs: Array<readonly [string, string]> = []
  let oneTimeCode: string | undefined
  for (const field of fields) {
    if (field.type === "OTP") {
      if (wanted.has("one_time_code")) {
        if (field.totp !== undefined && field.totp.length > 0)
          oneTimeCode = field.totp
        else if (field.value !== undefined && field.value.length > 0)
          fieldPairs.push(["one_time_code", field.value])
      }
      continue
    }
    const name = normalizeFieldName(field.label ?? field.id ?? "")
    if (
      name.length > 0 &&
      wanted.has(name) &&
      field.value !== undefined &&
      field.value.length > 0
    )
      fieldPairs.push([name, field.value])
  }
  if (
    wanted.has("one_time_code") &&
    oneTimeCode === undefined &&
    !fieldPairs.some(([name]) => name === "one_time_code")
  ) {
    const vaultArg = itemVaultId || itemVaultName
    const otp = await runOp(settings, [
      "item",
      "get",
      ...(vaultArg.length > 0 ? ["--vault", vaultArg] : []),
      "--otp",
      "--",
      externalId,
    ])
    if (otp.ok && otp.stdout.trim().length > 0) oneTimeCode = otp.stdout.trim()
  }
  const output: Types.Mutable<RuntimePasswordSourceOpenResult> = { secret }
  if (fieldPairs.length > 0) output.fields = Object.fromEntries(fieldPairs)
  if (oneTimeCode !== undefined) output.oneTimeCode = oneTimeCode
  return output
}

export async function onePasswordSave(
  settings: OnePasswordSettings,
  input: RuntimePasswordSourceSaveInput,
): Promise<RuntimePasswordSourceSaveResult> {
  if (!settings.allowWrite)
    throw new Error("Saving to 1Password is turned off for this Space.")
  const requestedVault = input.vault?.trim() ?? ""
  const defaultVault = configuredWriteVault(settings)
  const targetVault = requestedVault || defaultVault
  if (!targetVault)
    throw new Error(
      "Configure a 1Password vault in this Space's settings before saving.",
    )
  const allowedWriteVaults = new Set(
    [
      ...configuredVaults(settings),
      ...(defaultVault ? [defaultVault] : []),
    ].map((vault) => vault.toLowerCase()),
  )
  if (!allowedWriteVaults.has(targetVault.toLowerCase())) {
    throw new Error(
      "The requested 1Password vault is not configured for this Space.",
    )
  }
  const configuredTags = splitCsv(settings.tags)
  const tags = [
    ...new Set([
      ...configuredTags,
      ...(input.kind === "aws_sigv4" ? ["aws_sigv4"] : []),
    ]),
  ]
  const extraFields = Object.entries(input.fields ?? {}).map(([name, value]) =>
    name === "one_time_code"
      ? { id: name, label: name, type: "OTP", value }
      : { id: name, label: name, type: "CONCEALED", value },
  )
  const category = input.kind === "login" ? "LOGIN" : "API_CREDENTIAL"
  type OpCreateTemplate = {
    title: string
    category: string
    urls: ReadonlyArray<{ readonly primary: boolean; readonly href: string }>
    tags?: ReadonlyArray<string>
    fields: ReadonlyArray<{
      readonly id: string
      readonly type: string
      readonly purpose?: string
      readonly label: string
      readonly value: string
    }>
  }
  const template: OpCreateTemplate = {
    title: `${input.site} (${input.username})`,
    category,
    urls: [{ primary: true, href: `https://${input.site}` }],
    fields:
      input.kind === "login"
        ? [
            {
              id: "username",
              type: "STRING",
              purpose: "USERNAME",
              label: "username",
              value: input.username,
            },
            {
              id: "password",
              type: "CONCEALED",
              purpose: "PASSWORD",
              label: "password",
              value: input.secret,
            },
            ...extraFields,
          ]
        : input.kind === "aws_sigv4"
          ? [
              {
                id: "username",
                type: "STRING",
                purpose: "USERNAME",
                label: "access_key_id",
                value: input.username,
              },
              {
                id: "credential",
                type: "CONCEALED",
                purpose: "PASSWORD",
                label: "secret_access_key",
                value: input.secret,
              },
              ...extraFields,
            ]
          : [
              {
                id: "username",
                type: "STRING",
                purpose: "USERNAME",
                label: "username",
                value: input.username,
              },
              {
                id: "credential",
                type: "CONCEALED",
                purpose: "PASSWORD",
                label: "credential",
                value: input.secret,
              },
              ...extraFields,
            ],
  }
  if (tags.length > 0) template.tags = tags
  const result = await runOp(
    settings,
    ["item", "create", "--vault", targetVault, "--format", "json", "-"],
    JSON.stringify(template),
  )
  if (!result.ok) throw new Error(result.message)
  const created = decodeOpListItem(result.stdout)
  if (Option.isNone(created))
    throw new Error("Could not parse created 1Password item JSON.")
  if (created.value.id === undefined || created.value.id.trim().length === 0)
    throw new Error("1Password did not return an item ID after saving.")
  const fieldNames = Object.keys(input.fields ?? {}).sort()
  const saved: Types.Mutable<RuntimePasswordSourceSaveResult> = {
    externalId: created.value.id,
    site: input.site,
    username: input.username,
    kind: input.kind,
    vault: created.value.vault?.name?.trim() || targetVault,
  }
  if (fieldNames.length > 0) saved.fields = fieldNames
  return saved
}

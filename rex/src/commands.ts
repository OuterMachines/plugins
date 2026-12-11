import { Data, Effect, Schema } from "effect"

export type FlagSpec = {
  readonly long: string
  readonly short: string | undefined
  readonly takesValue: boolean
}

export type CommandSpec = {
  readonly flags: ReadonlyArray<FlagSpec>
  readonly subcommands: ReadonlyMap<string, string>
}

const SKIPPED_SECTIONS = new Set(["Usage:", "Examples:", "Example:"])
const FLAG_SECTIONS = new Set(["Options:", "Global options:", "Flags:"])
const FLAG_LINE =
  /^\s+(?:-([A-Za-z]), )?--([a-z0-9][a-z0-9-]*)(?: ([A-Za-z][A-Za-z0-9.]*))?(?:\s{2,}|$)/u
const COMMAND_LINE =
  /^ {2}([a-z][a-z0-9-]*)(?:, ([a-z][a-z0-9-]*))?(?:, ([a-z][a-z0-9-]*))?\s{2,}\S/u

export const parseHelp = (text: string): CommandSpec => {
  const flags: Array<FlagSpec> = []
  const subcommands = new Map<string, string>()
  let section = ""
  let seenUsage = false
  for (const line of text.split("\n")) {
    if (/^\S.*:$/u.test(line)) {
      section = line.trim()
      if (section === "Usage:") seenUsage = true
      continue
    }
    if (SKIPPED_SECTIONS.has(section)) continue
    if (FLAG_SECTIONS.has(section)) {
      const found = FLAG_LINE.exec(line)
      if (found?.[2] !== undefined)
        flags.push({
          long: found[2],
          short: found[1],
          takesValue: found[3] !== undefined && found[3] !== "count",
        })
      continue
    }
    if (!seenUsage) continue
    const command = COMMAND_LINE.exec(line)
    if (command?.[1] !== undefined)
      for (const name of [command[1], command[2], command[3]])
        if (name !== undefined) subcommands.set(name, command[1])
  }
  return { flags, subcommands }
}

export type ParsedCommand = {
  readonly args: ReadonlyArray<string>
  readonly path: ReadonlyArray<string>
  readonly known: boolean
  readonly positionals: ReadonlyArray<string>
  readonly program: ReadonlyArray<string> | undefined
  readonly flags: ReadonlyMap<string, string>
  readonly help: boolean
}

export class NotUnderstood extends Data.TaggedError("NotUnderstood")<{
  readonly message: string
}> {}

const PROGRAM_COMMANDS = new Set([
  "run",
  "split",
  "new",
  "session new",
  "window new",
])

const ACCEPTED_FORM =
  'Give the command path first, then each flag on its own as --name value, --name=value or -x value, a boolean bare or as =true or =false, and free text after "--", such as ["send", "-b", "Tests", "--", "npm test"].'

const notUnderstood = (why: string) =>
  new NotUnderstood({
    message: `Outer runs only what it can read for sure, and ${why}, so nothing ran. ${ACCEPTED_FORM}`,
  })

export const parseActing = <E, R>(
  args: ReadonlyArray<string>,
  specOf: (
    path: ReadonlyArray<string>,
  ) => Effect.Effect<CommandSpec | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const first = args[0]
    if (first === undefined) return yield* notUnderstood("no command was given")
    if (first.startsWith("-"))
      return yield* notUnderstood(`${first} comes before the command`)
    const root = yield* specOf([])
    if (root === undefined)
      return yield* notUnderstood(
        "Rex's own list of its commands could not be read",
      )
    let spec: CommandSpec | undefined = root
    const path: Array<string> = []
    let index = 0
    const MAX_SUBCOMMAND_DEPTH = 4
    while (
      index < args.length &&
      spec !== undefined &&
      path.length < MAX_SUBCOMMAND_DEPTH
    ) {
      const word = args[index] ?? ""
      if (word.startsWith("-") && spec.subcommands.size > 0)
        return yield* notUnderstood(
          `${word} comes before the rest of the command; put flags after the full command`,
        )
      const canonical: string | undefined = spec.subcommands.get(word)
      if (canonical === undefined) break
      path.push(canonical)
      index += 1
      spec = yield* specOf(path)
    }
    if (spec === undefined)
      return yield* notUnderstood(
        `Rex's help for rex ${path.join(" ")} could not be read`,
      )
    const known = path.length > 0
    const named = path.join(" ") || first
    const flags = new Map<string, string>()
    const positionals: Array<string> = []
    let rest: ReadonlyArray<string> | undefined
    let help = false
    while (index < args.length) {
      const arg = args[index] ?? ""
      index += 1
      if (arg === "--") {
        rest = args.slice(index)
        break
      }
      if (arg.startsWith("--")) {
        const equals = arg.indexOf("=")
        const name = arg.slice(2, equals === -1 ? undefined : equals)
        const flag = spec.flags.find((candidate) => candidate.long === name)
        if (flag === undefined || !known)
          return yield* notUnderstood(
            `--${name} is not a flag Rex lists for rex ${named}`,
          )
        if (flag.takesValue) {
          const value = equals === -1 ? args[index] : arg.slice(equals + 1)
          if (equals === -1) index += 1
          if (value === undefined)
            return yield* notUnderstood(`--${name} has no value`)
          flags.set(name, value)
          continue
        }
        const value = equals === -1 ? "true" : arg.slice(equals + 1)
        if (value !== "true" && value !== "false")
          return yield* notUnderstood(
            `--${name} takes no value but was given ${value}`,
          )
        if (name === "help" && value !== "true")
          return yield* notUnderstood("--help is given a value other than true")
        if (name === "help") help = true
        flags.set(name, value)
        continue
      }
      if (arg.startsWith("-") && arg.length > 1) {
        if (arg.length !== 2)
          return yield* notUnderstood(
            `${arg} joins flags, or a value to a flag, in one word`,
          )
        const letter = arg.slice(1)
        const flag = spec.flags.find((candidate) => candidate.short === letter)
        if (flag === undefined || !known)
          return yield* notUnderstood(
            `${arg} is not a flag Rex lists for rex ${named}`,
          )
        if (flag.takesValue) {
          const value = args[index]
          index += 1
          if (value === undefined)
            return yield* notUnderstood(`${arg} has no value`)
          flags.set(flag.long, value)
          continue
        }
        if (flag.long === "help") help = true
        flags.set(flag.long, "true")
        continue
      }
      if (spec.subcommands.has(arg))
        return yield* notUnderstood(
          `${arg} names a command of rex ${named}, after its flags; put flags after the full command`,
        )
      positionals.push(arg)
    }
    const program = PROGRAM_COMMANDS.has(path.join(" ")) ? rest : undefined
    return {
      args,
      path,
      known,
      positionals:
        rest !== undefined && program === undefined
          ? [...positionals, ...rest]
          : positionals,
      program,
      flags,
      help,
    } satisfies ParsedCommand
  })

const INPUT_METHOD = /write|paste|upload|key|event|clipboard|^input$/u

const READ_CLIENT_METHODS = new Set([
  "client.list",
  "client.inspect",
  "client.keymap",
])

const CHANGES_REX =
  /^(server|hosts|data)\.|^block\.(event|method|call)$|pair|update|setting|config|install|login|tailscale|script/u

const refusedApiMethod = (method: string) =>
  CHANGES_REX.test(method) ||
  (method.startsWith("client.") && !READ_CLIENT_METHODS.has(method))

const CLASSIFIED = new Set([
  "new",
  "ls",
  "run",
  "split",
  "do",
  "send",
  "send-key",
  "capture",
  "kill",
  "forward",
  "focus",
  "zoom",
  "move",
  "swap",
  "resize",
  "session new",
  "session ls",
  "session inspect",
  "session rename",
  "session move",
  "session kill",
  "window new",
  "window ls",
  "window inspect",
  "window focus",
  "window move",
  "window rename",
  "window close",
  "block ls",
  "block inspect",
  "block focus",
  "block types",
  "block send",
  "block send-key",
  "block capture",
  "block zoom",
  "block move",
  "block swap",
  "block stream",
  "block call",
  "block rename",
  "block close",
  "client ls",
  "client inspect",
  "events",
  "wait",
  "api call",
  "api ls",
  "api list",
  "api describe",
  "actions",
  "server status",
  "keymap",
  "whoami",
  "help",
  "version",
  "skill show",
  "skill status",
  "skill setup",
  "skill remove",
  "hosts",
  "hosts list",
  "hosts check",
])

export const methodName = (method: string) =>
  method.startsWith("com.superlogical.terminal.")
    ? method.slice("com.superlogical.terminal.".length)
    : method

const changesRex = (who: string) =>
  `${who} changes how the person's Rex is set up or run, which Outer leaves to the person: ask them to do it in Rex. Nothing ran.`

const fromElsewhere = (command: string) =>
  `rex ${command} reads its arguments from a file or standard input here, which a card cannot show; give them inline as JSON. Nothing ran.`

export const refusalOf = (parsed: ParsedCommand): string | undefined => {
  const first = parsed.path[0] ?? parsed.args[0] ?? ""
  if (!parsed.known || first.startsWith("_") || first === "completion")
    return `rex ${first} is not a command Rex lists for people to run, so Outer does not run it. Nothing ran.`
  if (parsed.flags.has("server") || parsed.flags.has("autostart"))
    return "This place is the Rex server on its own computer, so rex takes no --server or --autostart: another host is another place, and Outer never starts a Rex server. Nothing ran."
  if (parsed.help) return undefined
  const command = parsed.path.join(" ")
  if (first === "do")
    return "rex do runs an action or a Lua script, which can change the person's Rex server, so Outer does not run it. Use rex's own commands, such as run, send or focus. Nothing ran."
  if (first === "server" && command !== "server status")
    return changesRex(`rex ${command}`)
  if (
    first === "login-server" ||
    first === "config" ||
    first === "home" ||
    first === "terminfo" ||
    command === "skill setup" ||
    command === "skill remove" ||
    (first === "hosts" &&
      parsed.path.length > 1 &&
      !["list", "check"].includes(parsed.path[1] ?? ""))
  )
    return changesRex(`rex ${command}`)
  if (first === "events" || first === "forward" || command === "block stream")
    return `rex ${command} runs until it is stopped. Run it in a terminal of this Task's Rex session instead, such as rex run --label Events -- rex ${command} ..., and read that terminal with rex_look capture. Nothing ran.`
  if (command === "api call") {
    const method = parsed.positionals[0] ?? ""
    if (refusedApiMethod(method))
      return `rex api call ${method} is not run by Outer: it sends input, calls a block's own methods or changes the person's Rex server. Type with send or send-key. Nothing ran.`
    if (INPUT_METHOD.test(methodName(method)))
      return `rex api call ${method} sends input, which goes only through send and send-key, where Outer checks the terminal first. Nothing ran.`
    const body = parsed.positionals[1] ?? ""
    if (body.startsWith("@") || body === "-") return fromElsewhere(command)
  }
  if (command === "block call") {
    const method = methodName(parsed.positionals[0] ?? "")
    if (method !== "input_mode" && INPUT_METHOD.test(method))
      return `rex block call ${method} sends input, which goes only through send and send-key, where Outer checks the terminal first. Nothing ran.`
    const body = parsed.positionals[1] ?? ""
    if (body.startsWith("@") || body === "-") return fromElsewhere(command)
  }
  if (
    (command === "split" || (command === "run" && splitsOf(parsed))) &&
    !parsed.flags.has("block")
  )
    return `rex ${command} splits a pane: name the pane to split beside with -b, as Rex's guide does, so the card can say which. Nothing ran.`
  if (!CLASSIFIED.has(command))
    return `Outer does not know yet what rex ${command} does, so it does not run it. Nothing ran.`
  return undefined
}

const DIRECTIONS = new Set(["right", "left", "above", "below"])

export const splitsOf = (parsed: ParsedCommand) =>
  DIRECTIONS.has(parsed.flags.get("split") ?? "")

const READS_NO_SESSION = new Set([
  "ls",
  "session ls",
  "client ls",
  "block types",
  "api ls",
  "api list",
  "api describe",
  "actions",
  "server status",
  "keymap",
  "help",
  "version",
  "skill show",
  "skill status",
  "hosts list",
  "hosts check",
])

export const makesNoSessionOfItsOwn = (parsed: ParsedCommand) => {
  const command = parsed.path.join(" ")
  return (
    parsed.help ||
    parsed.flags.has("session") ||
    READS_NO_SESSION.has(command) ||
    (command === "session rename" && parsed.positionals.length > 1) ||
    command === "new" ||
    command === "session new" ||
    command === "kill" ||
    command === "session kill"
  )
}

export const typesInput = (parsed: ParsedCommand) => {
  const command = parsed.path.join(" ")
  return (
    command === "send" ||
    command === "send-key" ||
    command === "block send" ||
    command === "block send-key"
  )
}

export const LOOK_OPS = [
  "ls",
  "whoami",
  "version",
  "capture",
  "wait",
  "session_inspect",
  "window_ls",
  "window_inspect",
  "block_ls",
  "block_inspect",
  "block_types",
  "block_call",
  "client_ls",
  "actions",
  "api_list",
  "api_describe",
  "skill_show",
  "server_status",
  "help",
] as const

export const LOOK_METHODS = [
  "process",
  "modes",
  "input_mode",
  "size",
  "title",
  "pwd",
  "ports",
  "program_status",
  "format",
] as const

const DurationText = Schema.String.check(
  Schema.isPattern(/^\d{1,6}(ms|s|m|h)$/u),
)
const CommandWord = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u),
)

export const LookSchema = Schema.Struct({
  op: Schema.Literals(LOOK_OPS),
  session: Schema.optional(Schema.NonEmptyString),
  window: Schema.optional(Schema.NonEmptyString),
  block: Schema.optional(Schema.NonEmptyString),
  client: Schema.optional(Schema.NonEmptyString),
  method: Schema.optional(Schema.NonEmptyString),
  trim: Schema.optional(Schema.Boolean),
  unwrap: Schema.optional(Schema.Boolean),
  format: Schema.optional(Schema.Literals(["text", "html"])),
  for: Schema.optional(DurationText),
  command: Schema.optional(
    Schema.Array(CommandWord).check(Schema.isMaxLength(3)),
  ),
})
type Look = typeof LookSchema.Type

type LookPlan = {
  readonly argv: ReadonlyArray<string>
  readonly ownSession: boolean
  readonly helpPath: ReadonlyArray<string> | undefined
}

const valued = (name: string, value: string | undefined) =>
  value === undefined ? [] : [`--${name}=${value}`]

const after = (value: string | undefined) =>
  value === undefined ? [] : ["--", value]

const plan = (
  argv: ReadonlyArray<string>,
  ownSession = false,
  helpPath?: ReadonlyArray<string>,
): LookPlan => ({ argv, ownSession, helpPath })

export const lookPlan = (look: Look): LookPlan | string => {
  const scope = [
    ...valued("session", look.session),
    ...valued("window", look.window),
  ]
  const noSession = look.session === undefined
  const noTarget = noSession && look.window === undefined
  switch (look.op) {
    case "ls":
      return plan(["ls", "--json"])
    case "whoami":
      return plan(["whoami", "--json"])
    case "version":
      return plan(["version"])
    case "capture":
      return plan(
        [
          "capture",
          ...scope,
          ...valued("block", look.block),
          ...(look.trim === true ? ["--trim"] : []),
          ...(look.unwrap === true ? ["--unwrap"] : []),
          ...valued("format", look.format),
        ],
        noTarget && look.block === undefined,
      )
    case "wait":
      return look.block === undefined
        ? "wait needs block, the terminal to wait for, by its id or label."
        : plan(
            [
              "wait",
              ...scope,
              ...valued("for", look.for),
              "--json",
              "--",
              look.block,
            ],
            noTarget,
          )
    case "session_inspect":
      return plan(
        ["session", "inspect", "--json", ...after(look.session)],
        noSession,
      )
    case "window_ls":
      return plan(
        ["window", "ls", ...valued("session", look.session), "--json"],
        noSession,
      )
    case "window_inspect":
      return plan(
        [
          "window",
          "inspect",
          ...valued("session", look.session),
          "--json",
          ...after(look.window),
        ],
        noTarget,
      )
    case "block_ls":
      return plan(
        ["block", "ls", ...valued("session", look.session), "--json"],
        noSession,
      )
    case "block_inspect":
      return plan(
        ["block", "inspect", ...scope, "--json", ...after(look.block)],
        noTarget && look.block === undefined,
      )
    case "block_types":
      return plan(["block", "types", "--json"])
    case "block_call": {
      const method = methodName(look.method ?? "")
      if (!LOOK_METHODS.some((allowed) => allowed === method))
        return `block_call looks only with the methods ${LOOK_METHODS.join(", ")}; any other goes through rex.`
      return plan(
        [
          "block",
          "call",
          ...valued("session", look.session),
          ...valued("block", look.block),
          "--",
          method,
        ],
        noSession && look.block === undefined,
      )
    }
    case "client_ls":
      return plan([
        "client",
        "ls",
        ...valued("session", look.session),
        "--json",
      ])
    case "actions":
      return plan([...valued("client", look.client), "actions", "--json"])
    case "api_list":
      return plan(["api", "list"])
    case "api_describe":
      return look.method === undefined ||
        !/^[a-z][a-z0-9_.]{0,127}$/u.test(look.method)
        ? "api_describe needs method, a Rex API method name such as session.view."
        : plan(["api", "describe", "--json", "--", look.method])
    case "skill_show":
      return plan(["skill", "show"])
    case "server_status":
      return plan(["server", "status", "--json"])
  }
  return plan(
    ["help", "--", ...(look.command ?? [])],
    false,
    look.command ?? [],
  )
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/u

export const shellWords = (words: ReadonlyArray<string>) =>
  words
    .map((word) =>
      SHELL_SAFE.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`,
    )
    .join(" ")

const UNSEEN =
  /(?:(?! )\p{Zs})|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu

export const escapedText = (text: string) =>
  text.replaceAll(
    UNSEEN,
    (unseen) =>
      `\\u{${(unseen.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`,
  )

export const shown = (text: string) => {
  const escaped = escapedText(text)
  const longest = Math.max(
    0,
    ...[...escaped.matchAll(/`+/gu)].map((run) => run[0].length),
  )
  const fence = "`".repeat(longest + 1)
  const padded =
    escaped.startsWith("`") || escaped.endsWith("`") ? ` ${escaped} ` : escaped
  return `${fence}${padded}${fence}`
}

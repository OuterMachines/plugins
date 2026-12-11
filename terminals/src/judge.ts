import {
  decodeOwnShell,
  OpenSchema,
  SendSchema,
  TerminalSchema,
} from "#outer-terminals/calls"
import { INVISIBLE, keyName, renderKeys } from "@outermachines/terminals/keys"
import {
  bytesOf,
  onlyControl,
  onlySignals,
  renderedLine,
} from "@outermachines/terminals/send"
import {
  decodedOr,
  type Facts,
  type JsonObject,
  ToolRefusal,
  type Verdict,
} from "@outermachines/terminals/protocol"
import {
  formsEscape,
  installedPrograms,
  judgeMember,
  type MemberVerdict,
} from "@outermachines/terminals/readers"
import {
  type JobCommand,
  jobCommand,
  killLine,
  variablesUsed,
} from "@outermachines/terminals/supervisor"
import {
  CLOSE_TOOL,
  LIST_TOOL,
  OPEN_TOOL,
  READ_TOOL,
  SEND_TOOL,
  WAIT_TOOL,
} from "@outermachines/terminals/tools"
import { screenText } from "@outermachines/terminals/host"
import {
  OWN_SHELL_REASONS,
  OWN_SHELL_SENTENCES,
} from "#outer-terminals/wording"
import type {
  DescribeCallAsk,
  DescribedCall,
} from "@outer/gate/contracts/place-server"
import {
  Effect,
  type FileSystem,
  Option,
  type Path,
  Schema,
  type Types,
} from "effect"

const SCREEN_LINES_SHOWN = 8
const CONTROL_IN_LINE = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/u
const CLIPPED_AT = 200

type InFrontFound = {
  readonly reader: string | null
  readonly unchecked: string | null
  readonly escape: string | null
}

const NOTHING_IN_FRONT: InFrontFound = {
  reader: null,
  unchecked: null,
  escape: null,
}

type ShellJob = Exclude<JobCommand, { readonly kind: "kill" }>

type Judged =
  | { readonly kind: "looks" }
  | {
      readonly kind: "runs"
      readonly line: string
      readonly shown: string
      readonly say: string | undefined
      readonly context: JsonObject
    }
  | { readonly kind: "job"; readonly command: ShellJob }
  | {
      readonly kind: "acts"
      readonly program: string
      readonly say: string
      readonly context: JsonObject
      readonly full: boolean
      readonly bytes: string
    }
  | { readonly kind: "refused"; readonly message: string }
  | {
      readonly kind: "hand_over"
      readonly say: string
      readonly refused: string
    }

export type PlaceFacts = {
  readonly bash: boolean
  readonly yours: boolean
}

export type FactsSource = {
  readonly facts: (input: {
    readonly terminal: string
    readonly task: string | undefined
    readonly person: boolean
  }) => Effect.Effect<Facts, ToolRefusal>
  readonly place: Effect.Effect<PlaceFacts, ToolRefusal>
}

type SendCall = {
  readonly terminal: string
  readonly text: string | undefined
  readonly keys: ReadonlyArray<string>
  readonly task: string | undefined
  readonly person: boolean
}

const refuse = (message: string) => Effect.fail(new ToolRefusal({ message }))

function signatureOf(
  judged: Judged,
  facts: Pick<Facts, "front" | "startedBy">,
) {
  if (judged.kind === "runs")
    return JSON.stringify([
      judged.kind,
      judged.line,
      judged.context.folder ?? null,
      judged.context.variables ?? null,
    ])
  if (judged.kind === "acts")
    return JSON.stringify([
      judged.kind,
      judged.program,
      judged.full,
      facts.front?.group ?? null,
      facts.startedBy,
    ])
  if (judged.kind === "job")
    return JSON.stringify([judged.kind, judged.command])
  return JSON.stringify([judged.kind])
}

function judgedAs(
  described: string | undefined,
  judged: Judged,
  facts: Pick<Facts, "front" | "startedBy">,
) {
  if (described === signatureOf(judged, facts)) return true
  return (
    judged.kind === "acts" &&
    !judged.full &&
    described === signatureOf({ ...judged, full: true }, facts)
  )
}

function fenced(lines: ReadonlyArray<string>) {
  const longest = Math.max(
    2,
    ...lines.flatMap((line) =>
      (line.match(/`+/gu) ?? []).map((run) => run.length),
    ),
  )
  const fence = "`".repeat(longest + 1)
  return [fence, ...lines, fence].join("\n")
}

function inlineCode(value: string) {
  let shown = ""
  for (const char of value)
    shown += INVISIBLE.test(char)
      ? `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`
      : char
  const longest = Math.max(
    0,
    ...(shown.match(/`+/gu) ?? []).map((run) => run.length),
  )
  const fence = "`".repeat(longest + 1)
  const padded =
    shown.startsWith("`") || shown.endsWith("`") ? ` ${shown} ` : shown
  return `${fence}${padded}${fence}`
}

function clipped(value: string) {
  const first = value.split("\n")[0] ?? ""
  return first.length > CLIPPED_AT || first.length < value.length
    ? `${first.slice(0, CLIPPED_AT)}...`
    : first
}

function lastLines(screen: ReadonlyArray<string>, count: number) {
  const lines = [...screen]
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop()
  return lines.slice(-count)
}

const inFrontFound = (front: NonNullable<Facts["front"]>, sending: string) =>
  Effect.gen(function* () {
    const installed = yield* installedPrograms(front.path)
    const verdicts: Array<MemberVerdict> = []
    for (const member of front.members)
      verdicts.push(yield* judgeMember(member, installed))
    const reader = verdicts.find((verdict) => verdict.reader === "reads")
    const unchecked = verdicts.find((verdict) => verdict.reader === "unchecked")
    const escape = verdicts.find(
      (verdict) =>
        verdict.escapes !== null &&
        formsEscape(verdict.escapes, front.typed, sending),
    )
    const found: InFrontFound = {
      reader: reader?.program ?? null,
      unchecked: unchecked?.program ?? null,
      escape: escape?.program ?? null,
    }
    return found
  })

function shellLine(
  facts: Facts,
  supervised: NonNullable<Facts["supervised"]>,
  text: string | undefined,
  keys: ReadonlyArray<string>,
): Judged {
  const names = keys.map(keyName)
  const typed = (text ?? "").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  if (
    typed === "" &&
    names.length > 0 &&
    names.every((name) => name === "C-c" || name === "C-l")
  )
    return { kind: "looks" }
  const enter = names.length === 1 && names[0] === "Enter"
  const line = enter ? typed : typed.replace(/\n$/u, "")
  const whole =
    (enter || (names.length === 0 && typed.endsWith("\n"))) &&
    !CONTROL_IN_LINE.test(line)
  if (!whole) {
    const extra = [
      ...names.filter((name) => name !== "Enter"),
      ...(CONTROL_IN_LINE.test(line) ? ["control characters in the text"] : []),
    ]
    return {
      kind: "refused",
      message: `${facts.id} is at its prompt: terminal_send there takes one command line as text ending in the key Enter, and nothing else. ${extra.length === 0 ? "Text without Enter is not a line" : `${extra.join(", ")} would not be part of the line`}, so nothing was typed. Send the whole line as text with keys ["Enter"]; C-c alone clears the line and C-l alone redraws the screen.`,
    }
  }
  if (line.trim() === "") return { kind: "looks" }
  const job = jobCommand(line)
  if (job !== null && job.kind !== "kill") return { kind: "job", command: job }
  const resolved =
    job?.kind === "kill" ? killLine(supervised.jobs, job.words) : line
  if (resolved === null)
    return {
      kind: "refused",
      message: `${line.trim()} names a job ${facts.id} does not have; terminal_list shows its jobs. Nothing ran.`,
    }
  const used = variablesUsed(resolved, supervised.state)
  const say =
    used.size === 0
      ? undefined
      : [...used]
          .map(
            ([name, found]) =>
              `where ${inlineCode(found.bare ? name : `$${name}`)} is ${inlineCode(clipped(found.value))}`,
          )
          .join("\n")
  const context: JsonObject = {
    terminal: `${facts.id} (${facts.label})`,
    folder: supervised.state.folder,
    variables: Object.fromEntries(
      [...used].map(([name, found]) => [name, found.value]),
    ),
    ...(resolved === line ? {} : { typed: line }),
  }
  return { kind: "runs", line: resolved, shown: line, say, context }
}

function programInput(input: {
  readonly facts: Facts
  readonly text: string | undefined
  readonly keys: ReadonlyArray<string>
  readonly found: InFrontFound
  readonly bytes: string
}): Judged {
  const { facts, found } = input
  const program = found.reader ?? found.escape ?? facts.program
  const startedBy =
    facts.startedBy === null
      ? ""
      : ` (started by ${JSON.stringify(facts.startedBy.slice(0, 80))})`
  const keysText = renderKeys(input.text, input.keys)
  const shown = lastLines(facts.screen, SCREEN_LINES_SHOWN)
  const discarded =
    facts.supervised === null
      ? ""
      : ` Whatever ${program} does not read is discarded when it ends.`
  const ownShell = Option.getOrNull(decodeOwnShell(facts.ownShell))
  const reader =
    ownShell !== null
      ? null
      : found.reader !== null
        ? `this sends a command line to ${found.reader}, which Outer cannot read`
        : found.escape !== null
          ? `with what was typed into ${found.escape} since it came to the front, this could open its shell escape, which Outer cannot read`
          : found.unchecked !== null
            ? `Outer has not yet checked whether ${found.unchecked} is a program that reads command lines`
            : null
  const full = ownShell !== null || reader !== null
  const say = [
    ...(ownShell === null
      ? []
      : [
          ownShell === "full_access"
            ? `This terminal was ${OWN_SHELL_REASONS.full_access}, so everything typed in it takes a full review.`
            : `In this place ${OWN_SHELL_SENTENCES[ownShell]}.`,
        ]),
    ...(reader === null
      ? []
      : [
          `Full review: ${reader}, so no earlier review or approval covers it.`,
        ]),
    `Type ${keysText} into ${program}${startedBy} in the terminal ${facts.id} (${facts.label}).${discarded}`,
    ...(shown.length === 0 ? [] : ["The end of its screen:", fenced(shown)]),
  ].join("\n")
  const context: JsonObject = {
    terminal: `${facts.id} (${facts.label})`,
    program,
    startedBy: facts.startedBy ?? "",
    keys: keysText,
    screen: screenText(facts.screen),
    scrollback: screenText(facts.scrollback),
    earlierSends: facts.sent.map((sent) => ({
      at: sent.at,
      to: sent.to,
      keys: sent.keys,
    })),
    ...(ownShell === null
      ? reader === null
        ? {}
        : { fullReview: reader }
      : { fullReview: OWN_SHELL_REASONS[ownShell] }),
  }
  return {
    kind: "acts",
    program,
    say,
    context,
    full,
    bytes: input.bytes,
  }
}

const judgeSend = (input: {
  readonly facts: Facts
  readonly text: string | undefined
  readonly keys: ReadonlyArray<string>
  readonly person: boolean
}) =>
  Effect.gen(function* () {
    const { facts, text, keys } = input
    if (!facts.alive) {
      const refused: Judged = {
        kind: "refused",
        message: `${facts.described}, so nothing was typed.`,
      }
      return refused
    }
    if (!input.person && facts.typing) {
      const refused: Judged = {
        kind: "refused",
        message: `The person is typing in this terminal (${facts.id}), so nothing was typed. You will be told here once they detach; read it then.`,
      }
      return refused
    }
    if (facts.hiddenInput && !onlyControl(text, keys)) {
      const handOver: Judged = {
        kind: "hand_over",
        say: `The terminal ${facts.id} (${facts.label}) is asking for input it does not show, such as a password. Type it yourself with outer terminal attach ${facts.id}`,
        refused: `${facts.id} is reading input it does not show, as a password prompt does, so nothing was typed: it was handed to the person.`,
      }
      return handOver
    }
    const bytes = yield* bytesOf(facts.applicationCursor, text, keys)
    const found =
      facts.front === null || onlySignals(text, keys)
        ? NOTHING_IN_FRONT
        : yield* inFrontFound(facts.front, bytes)
    const supervised = facts.supervised
    if (supervised === null)
      return programInput({ facts, text, keys, found, bytes })
    if (facts.atPrompt) return shellLine(facts, supervised, text, keys)
    if (supervised.waiting) {
      const waiting: Judged =
        onlyControl(text, keys) &&
        keys.length === 1 &&
        keyName(keys[0] ?? "") === "C-c"
          ? { kind: "looks" }
          : {
              kind: "refused",
              message: `${facts.id} is waiting for its jobs to end, so nothing was typed; terminal_wait waits on it, and C-c alone stops waiting.`,
            }
      return waiting
    }
    if (!supervised.writable) {
      const between: Judged = {
        kind: "refused",
        message: `${facts.id} is between programs (${facts.state}), so nothing was typed; read it and send again.`,
      }
      return between
    }
    return programInput({ facts, text, keys, found, bytes })
  })

function approvalFor(id: string) {
  return {
    scope: id,
    label: `Approve for this Task, in ${id} only`,
  }
}

function describedOf(
  judged: Judged,
  id: string,
  serves: "task" | "space",
): DescribedCall {
  if (judged.kind === "looks" || judged.kind === "job") return { kind: "looks" }
  if (judged.kind === "runs") {
    const runs: Types.Mutable<Extract<DescribedCall, { kind: "runs" }>> = {
      kind: "runs",
      command: judged.line,
      context: judged.context,
    }
    if (judged.say !== undefined) runs.say = judged.say
    return runs
  }
  if (judged.kind === "acts") {
    const acts: Types.Mutable<Extract<DescribedCall, { kind: "acts" }>> = {
      kind: "acts",
      say: judged.say,
      context: judged.context,
      approval: approvalFor(id),
    }
    if (serves === "space") acts.reuseLag = 1
    if (judged.full) acts.review = "full"
    return acts
  }
  if (judged.kind === "refused")
    return { kind: "refused", message: judged.message }
  return { kind: "hand_over", say: judged.say, refused: judged.refused }
}

function verdictOf(input: {
  readonly judged: Extract<
    Judged,
    { readonly kind: "runs" | "job" | "looks" | "acts" }
  >
  readonly facts: Facts
  readonly text: string | undefined
  readonly keys: ReadonlyArray<string>
}): Verdict {
  const { judged, facts } = input
  const front = {
    group: facts.front?.group ?? null,
    typed: facts.front?.typed ?? null,
    atPrompt: facts.atPrompt,
  }
  const keys = renderKeys(input.text, input.keys)
  if (judged.kind === "runs")
    return {
      front,
      keys,
      act: { kind: "runs", line: judged.line, shown: judged.shown },
    }
  if (judged.kind === "job")
    return {
      front,
      keys,
      act: {
        kind: "job",
        command: judged.command,
        shown: renderedLine(input.text),
      },
    }
  if (judged.kind === "looks")
    return {
      front,
      keys,
      act: { kind: "looks", names: input.keys.map(keyName) },
    }
  return {
    front,
    keys,
    act: {
      kind: "acts",
      bytes: judged.bytes,
      to: judged.program,
      controlOnly: onlyControl(input.text, input.keys),
    },
  }
}

const openKey = (args: Schema.Schema.Type<typeof OpenSchema>) =>
  JSON.stringify([args.command ?? "", args.folder ?? "", args.label ?? ""])

const sendKey = (
  terminal: string,
  text: string | undefined,
  keys: ReadonlyArray<string>,
) => JSON.stringify([terminal, text ?? "", keys])

type Judge = {
  readonly describe: (
    asked: DescribeCallAsk,
    source: FactsSource,
  ) => Effect.Effect<DescribedCall, never, FileSystem.FileSystem | Path.Path>
  readonly send: (
    call: SendCall,
    source: FactsSource,
  ) => Effect.Effect<Verdict, ToolRefusal, FileSystem.FileSystem | Path.Path>
  readonly opening: (
    args: Schema.Schema.Type<typeof OpenSchema>,
  ) => "full" | "plain" | undefined
}

const MAX_JUDGE_CACHE_ENTRIES = 512

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V) {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_JUDGE_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export function makeJudge(serves: "task" | "space"): Judge {
  const described = new Map<string, string>()
  const openGuesses = new Map<string, "full" | "plain">()

  const callerSendKey = (
    terminal: string,
    text: string | undefined,
    keys: ReadonlyArray<string>,
    task: string | undefined,
    person: boolean,
  ) =>
    JSON.stringify([
      person ? "person" : (task ?? ""),
      sendKey(terminal, text, keys),
    ])

  const describeOpen = (asked: DescribeCallAsk, source: FactsSource) =>
    Effect.gen(function* () {
      const args = yield* decodedOr(
        Schema.decodeUnknownOption(OpenSchema),
        asked.arguments,
        OPEN_TOOL,
      )
      const command = args.command?.trim() ?? ""
      if (command === "") {
        const looks: DescribedCall = { kind: "looks" }
        return looks
      }
      const place = yield* source.place
      const own =
        asked.person !== undefined
          ? null
          : place.yours
            ? "yours"
            : place.bash
              ? null
              : "no_bash"
      setBoundedMap(openGuesses, openKey(args), own === null ? "plain" : "full")
      const folder = args.folder?.trim()
      const hasFolder = folder !== undefined && folder.length > 0
      if (own === null) {
        const runs: DescribedCall = {
          kind: "runs",
          command: args.command ?? command,
          ...(hasFolder
            ? {
                say: `In folder ${inlineCode(folder)}.`,
                context: { folder },
              }
            : {}),
        }
        return runs
      }
      const full: DescribedCall = {
        kind: "runs",
        command: args.command ?? command,
        review: "full",
        say: hasFolder
          ? `Full review: ${OWN_SHELL_REASONS[own]}, and this command opens such a terminal in ${inlineCode(folder)}.`
          : `Full review: ${OWN_SHELL_REASONS[own]}, and this command opens such a terminal.`,
        context: {
          fullReview: OWN_SHELL_REASONS[own],
          ...(hasFolder ? { folder } : {}),
        },
      }
      return full
    })

  const describeClose = (asked: DescribeCallAsk, source: FactsSource) =>
    Effect.gen(function* () {
      const args = yield* decodedOr(
        Schema.decodeUnknownOption(TerminalSchema),
        asked.arguments,
        CLOSE_TOOL,
      )
      const facts = yield* source.facts({
        terminal: args.terminal,
        task: asked.task,
        person: asked.person !== undefined,
      })
      if (!facts.alive || (facts.others === 0 && facts.atPrompt)) {
        const looks: DescribedCall = { kind: "looks" }
        return looks
      }
      const acts: DescribedCall = {
        kind: "acts",
        say: `Close the terminal ${facts.id} (${facts.label}) and end what runs in it: it is ${facts.state}.`,
        approval: approvalFor(facts.id),
      }
      return acts
    })

  const describeSend = (asked: DescribeCallAsk, source: FactsSource) =>
    Effect.gen(function* () {
      const args = yield* decodedOr(
        Schema.decodeUnknownOption(SendSchema),
        asked.arguments,
        SEND_TOOL,
      )
      const keys = args.keys ?? []
      const facts = yield* source.facts({
        terminal: args.terminal,
        task: asked.task,
        person: asked.person !== undefined,
      })
      const judged = yield* judgeSend({
        facts,
        text: args.text,
        keys,
        person: asked.person !== undefined,
      })
      if (judged.kind !== "refused" && judged.kind !== "hand_over") {
        setBoundedMap(
          described,
          callerSendKey(
            facts.id,
            args.text,
            keys,
            asked.task,
            asked.person !== undefined,
          ),
          signatureOf(judged, facts),
        )
      }
      return describedOf(judged, facts.id, serves)
    })

  const describe = (asked: DescribeCallAsk, source: FactsSource) =>
    Effect.gen(function* () {
      switch (asked.name) {
        case READ_TOOL:
        case WAIT_TOOL:
        case LIST_TOOL: {
          const looks: DescribedCall = { kind: "looks" }
          return looks
        }
        case OPEN_TOOL:
          return yield* describeOpen(asked, source)
        case CLOSE_TOOL:
          return yield* describeClose(asked, source)
        case SEND_TOOL:
          return yield* describeSend(asked, source)
        default: {
          const refused: DescribedCall = {
            kind: "refused",
            message: `This server has no tool named ${asked.name}.`,
          }
          return refused
        }
      }
    }).pipe(
      Effect.catchTag("ToolRefusal", (refusal) =>
        Effect.succeed<DescribedCall>({
          kind: "refused",
          message: refusal.message,
        }),
      ),
    )

  const send = (call: SendCall, source: FactsSource) =>
    Effect.gen(function* () {
      const facts = yield* source.facts({
        terminal: call.terminal,
        task: call.task,
        person: call.person,
      })
      const judged = yield* judgeSend({
        facts,
        text: call.text,
        keys: call.keys,
        person: call.person,
      })
      const key = callerSendKey(
        facts.id,
        call.text,
        call.keys,
        call.task,
        call.person,
      )
      const wanted = described.get(key)
      described.delete(key)
      if (judged.kind === "refused") return yield* refuse(judged.message)
      if (judged.kind === "hand_over") return yield* refuse(judged.refused)
      if (!call.person && !judgedAs(wanted, judged, facts))
        return yield* refuse(
          `${facts.id} changed between Outer judging this call and typing it (it is now ${facts.state}), so nothing was typed; read it and send again.`,
        )
      return verdictOf({ judged, facts, text: call.text, keys: call.keys })
    })

  const opening = (args: Schema.Schema.Type<typeof OpenSchema>) => {
    const key = openKey(args)
    const guessed = openGuesses.get(key)
    openGuesses.delete(key)
    return guessed
  }

  return { describe, send, opening }
}

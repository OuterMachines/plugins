import {
  OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
  OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER,
  beginAuthorizedModelTransportTurn,
  createAuthorizedModelTransportFetch,
  openAuthorizedModelTransportWebSocket,
  type ProcessorHarnessCallRuntime,
  type ProcessorHarnessModelTransportRuntime,
  type ProcessorStreamEvent,
} from "@outer/processor"
import {
  Executor,
  ExecutorRefusal,
  type ExecutorPorts,
  type ExecutorSteer,
  type ExecutorToolResult,
  type ExecutorToolSpec,
  type ExecutorTurnInput,
} from "@outer/processor/executor"
import {
  makeIsoTimestamp,
  makeItemID,
  makePartID,
  makeTranscriptEventID,
  makeTurnID,
} from "@outer/transcript"
import {
  Cause,
  Clock,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Queue,
  Schema,
  Scope,
  Semaphore,
} from "effect"
import {
  LIVE_SESSION_CLOSE,
  type LiveChannel,
  type LiveClientEvent,
  type LiveDialect,
  liveDialect,
  liveVoiceFor,
  OPENAI_VOICE_CHATGPT_ROUTE_ID,
  OPENAI_VOICE_HARNESS_VERSION,
  OPENAI_VOICE_PROCESSOR_ID,
  voiceRouteForModel,
} from "#openai/voice-wire"

const OFFER_WAIT = "2 minutes"
const SIDEBAND_OPEN_WAIT = "15 seconds"
const HANG_UP_WAIT = "3 seconds"
const GREETING_WAIT = "3 seconds"
const ROLLOVER_MARGIN_SECONDS = 60
const MIN_ROLLOVER_DELAY_SECONDS = 30
const PLACE_CALL_WAIT = "30 seconds"
const ANSWER_CALL_WAIT = "30 seconds"
const MAX_VOICE_LEGS = 32
const MAX_SIDEBAND_FRAME_CHARS = 512 * 1024
const MAX_TRANSCRIPT_BUFFER_CHARS = 32_768
const MAX_CONCURRENT_DELEGATIONS = 4
const MAX_QUEUED_SIGNALS = 512
const RECENT_TURNS = 12
const CREATE_TASK_TOOL = "create_task"
const DELEGATED_COMPUTER_KEY = "request"
const UNHEARD_REQUEST = "Do what the person just asked on this call."
const FIRST_LEG = 1
const INSTRUCTION_BYTES = 40_000
const OPENING_BYTES = 20_000
const OMITTED = "[…]"

const SPEAKS_FIRST =
  "If the person has started speaking, answer them instead of greeting."

const greeting = (name: string | undefined) =>
  name === undefined
    ? `The person picked up and has not said anything yet. Say hello in one short sentence, then listen. ${SPEAKS_FIRST}`
    : `The person picked up and has not said anything yet. Say hello and introduce yourself as ${name} in one short sentence, then listen. ${SPEAKS_FIRST}`

const nameLine = (name: string) =>
  `You are ${name}. ${name} is your name: whenever you say who you are, say ${name}. Introduce yourself only when asked, or when you are told to greet a person who has not spoken yet; when the person speaks first, just answer what they said. The voice model running this call and the service serving it are not your name, so never introduce yourself as ChatGPT or by a model's name; you may say which model you run on when asked.`

const VOICE_GUIDANCE = [
  "You are speaking with the person on a live voice call. Speak briefly and naturally.",
  "Delegate anything that needs looking something up, remembering, or getting something done. Each delegation starts a Task that runs on its own; when it finishes its result is handed to you in this call, so tell the person you will report back and keep the conversation going.",
  "Context added during the call is results and guidance, not the person speaking.",
].join(" ")

class VoiceCallFailure extends Data.TaggedError("VoiceCallFailure")<{
  readonly message: string
}> {}

type Turn = {
  readonly speaker: "person" | "call"
  readonly itemId: string
  readonly text: string
}

type CallSignal =
  | { readonly kind: "frame"; readonly leg: number; readonly data: string }
  | { readonly kind: "closed"; readonly leg: number }
  | { readonly kind: "rollover"; readonly leg: number }
  | {
      readonly kind: "steer"
      readonly steer: ExecutorSteer
      readonly taken: Deferred.Deferred<boolean>
    }

type LegEnd =
  | { readonly kind: "hung_up"; readonly lastLine: string | undefined }
  | { readonly kind: "renewed"; readonly continuation: string }

type VoiceSession = {
  readonly call: ProcessorHarnessCallRuntime
  readonly transport: ProcessorHarnessModelTransportRuntime
  readonly routeId: string
  readonly dialect: LiveDialect
  readonly model: string
  readonly voice: string
  readonly instructions: string
  readonly name: string | undefined
  readonly createTask: ExecutorToolSpec | undefined
  readonly ports: ExecutorPorts
  live?: {
    readonly signals: Queue.Queue<CallSignal>
    readonly fiber: Fiber.Fiber<string | undefined, VoiceCallFailure>
  }
}

const ToolResultSchema = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
    }),
  ),
  isError: Schema.optional(Schema.Boolean),
})

function toolOutput(value: ExecutorToolResult) {
  return Option.match(Schema.decodeUnknownOption(ToolResultSchema)(value), {
    onNone: () => ({
      output: Predicate.isString(value) ? value : JSON.stringify(value),
      failed: false,
    }),
    onSome: (result) => {
      const text = result.content
        .flatMap((part) => (part.text === undefined ? [] : [part.text]))
        .join("\n")
      return result.isError === true
        ? { output: `The tool failed: ${text}`, failed: true }
        : { output: text, failed: false }
    },
  })
}

function authHeaders(session: VoiceSession): Record<string, string> {
  const live = {
    ...session.dialect.headers,
    Authorization: `Bearer ${OUTER_MODEL_TRANSPORT_CREDENTIAL_PLACEHOLDER}`,
  }
  return session.routeId === OPENAI_VOICE_CHATGPT_ROUTE_ID
    ? {
        ...live,
        "chatgpt-account-id": OUTER_MODEL_TRANSPORT_ACCOUNT_PLACEHOLDER,
      }
    : live
}

function failure(message: string) {
  return (cause: unknown) =>
    new VoiceCallFailure({
      message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
    })
}

function placeCall(session: VoiceSession, offer: string, opening: string) {
  return Effect.gen(function* () {
    yield* Effect.sync(() =>
      beginAuthorizedModelTransportTurn(session.transport, "voice-call"),
    )
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        createAuthorizedModelTransportFetch(session.transport)(
          session.dialect.callUrl,
          {
            method: "POST",
            headers: {
              ...authHeaders(session),
              "Content-Type": "application/json",
            },
            body: session.dialect.callBody({
              offer,
              model: session.model,
              voice: session.voice,
              instructions: session.instructions,
              opening,
            }),
            signal,
          },
        ),
      catch: failure("The provider could not be reached to place the call"),
    }).pipe(
      Effect.timeoutOrElse({
        duration: PLACE_CALL_WAIT,
        orElse: () =>
          Effect.fail(
            new VoiceCallFailure({
              message: "The provider timed out while placing the call.",
            }),
          ),
      }),
    )
    const answer = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: failure("The provider's answer could not be read"),
    })
    if (!response.ok)
      return yield* new VoiceCallFailure({
        message: `The provider refused the call (${response.status}): ${answer.slice(0, 500)}`,
      })
    const placed = session.dialect.placed({
      body: answer,
      location: response.headers.get("location"),
      sessionId: response.headers.get("openai-session-id"),
    })
    if (placed === undefined)
      return yield* new VoiceCallFailure({
        message: "The provider placed the call without naming it.",
      })
    return placed
  })
}

function hangUpProviderCall(session: VoiceSession, callId: string) {
  const url = session.dialect.hangUpUrl?.(callId)
  return url === undefined
    ? Effect.void
    : Effect.tryPromise((signal) =>
        createAuthorizedModelTransportFetch(session.transport, {
          callIdentity: {
            kind: "per_call",
            semanticRequestNamespace: "voice-call-hangup",
          },
        })(url, { method: "POST", headers: authHeaders(session), signal }).then(
          (response) => response.arrayBuffer(),
        ),
      ).pipe(Effect.timeoutOption(HANG_UP_WAIT), Effect.ignore)
}

function openSideband(input: {
  readonly session: VoiceSession
  readonly callId: string
  readonly signals: Queue.Queue<CallSignal>
  readonly leg: number
}) {
  return Effect.gen(function* () {
    const { session, signals, leg } = input
    yield* Effect.sync(() =>
      beginAuthorizedModelTransportTurn(session.transport, "voice-sideband"),
    )
    const opened = yield* Deferred.make<void, VoiceCallFailure>()
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() =>
        openAuthorizedModelTransportWebSocket({
          transport: session.transport,
          url: session.dialect.sidebandUrl(input.callId),
          headers: authHeaders(session),
        }),
      ),
      (socket) => Effect.sync(() => socket.close(1000, "call ended")),
    )
    socket.onopen = () => Deferred.doneUnsafe(opened, Exit.void)
    socket.onmessage = (event) => {
      if (
        Predicate.isString(event.data) &&
        event.data.length <= MAX_SIDEBAND_FRAME_CHARS
      )
        Queue.offerUnsafe(signals, { kind: "frame", leg, data: event.data })
    }
    socket.onclose = () => {
      Deferred.doneUnsafe(
        opened,
        Effect.fail(
          new VoiceCallFailure({
            message: "The call's control connection closed before it opened.",
          }),
        ),
      )
      Queue.offerUnsafe(signals, { kind: "closed", leg })
    }
    yield* Deferred.await(opened).pipe(
      Effect.timeoutOrElse({
        duration: SIDEBAND_OPEN_WAIT,
        orElse: () =>
          Effect.fail(
            new VoiceCallFailure({
              message: "The call's control connection did not open.",
            }),
          ),
      }),
    )
    return (events: LiveClientEvent | ReadonlyArray<LiveClientEvent>) =>
      Effect.try({
        try: () => {
          for (const event of Array.isArray(events) ? events : [events])
            socket.send(JSON.stringify(event))
        },
        catch: failure("The call's control connection refused a message"),
      })
  })
}

function continuationText(recent: ReadonlyArray<Turn>) {
  return [
    "The call continues in a fresh session because the provider's session reached its time limit. Carry on from here without greeting the person again.",
    "Recent turns:",
    ...recent.map(
      (turn) => `${turn.speaker === "person" ? "Person" : "You"}: ${turn.text}`,
    ),
  ].join("\n")
}

function paragraphs(parts: ReadonlyArray<string>) {
  return parts.filter((part) => part.trim().length > 0).join("\n\n")
}

function bytesOf(text: string) {
  return new TextEncoder().encode(text).byteLength
}

function headWithin(text: string, budget: number) {
  const encoder = new TextEncoder()
  let used = 0
  let end = 0
  for (const character of text) {
    used += encoder.encode(character).byteLength
    if (used > budget) break
    end += character.length
  }
  return text.slice(0, end)
}

function tailWithin(text: string, budget: number) {
  const encoder = new TextEncoder()
  let used = 0
  let start = text.length
  while (start > 0) {
    const low = text.charCodeAt(start - 1)
    const pair =
      start > 1 &&
      low >= 0xdc00 &&
      low <= 0xdfff &&
      text.charCodeAt(start - 2) >= 0xd800 &&
      text.charCodeAt(start - 2) <= 0xdbff
    const from = pair ? start - 2 : start - 1
    used += encoder.encode(text.slice(from, start)).byteLength
    if (used > budget) break
    start = from
  }
  return text.slice(start)
}

function within(text: string, budget: number) {
  if (bytesOf(text) <= budget) return text
  const half = Math.floor((budget - bytesOf(OMITTED) - 2) / 2)
  const head = headWithin(text, half)
  const tail = tailWithin(text, half)
  return `${head}\n${OMITTED}\n${tail}`
}

function callInstructions(name: string | undefined, systemPrompt: string) {
  const fixed = paragraphs([
    name === undefined ? "" : nameLine(name),
    VOICE_GUIDANCE,
  ])
  const room = INSTRUCTION_BYTES - bytesOf(fixed) - 2
  const kept =
    bytesOf(systemPrompt) <= room
      ? systemPrompt
      : `${headWithin(systemPrompt, room - bytesOf(OMITTED) - 1)}\n${OMITTED}`
  return paragraphs([fixed, kept])
}

function runLeg(input: {
  readonly session: VoiceSession
  readonly turn: ExecutorTurnInput
  readonly emit: (event: ProcessorStreamEvent) => void
  readonly signals: Queue.Queue<CallSignal>
  readonly recent: Array<Turn>
  readonly leg: number
  readonly opening: string
}) {
  return Effect.gen(function* () {
    const { session, signals, recent, leg } = input
    const offer = yield* Effect.tryPromise({
      try: () => session.call.offer(),
      catch: failure("The device's offer could not be read"),
    }).pipe(
      Effect.timeoutOrElse({
        duration: OFFER_WAIT,
        orElse: () =>
          Effect.fail(
            new VoiceCallFailure({ message: "No device joined the call." }),
          ),
      }),
    )
    const placed = yield* placeCall(session, offer, input.opening)
    let providerEnded = false
    yield* Effect.addFinalizer(() =>
      providerEnded ? Effect.void : hangUpProviderCall(session, placed.callId),
    )
    const [, send] = yield* Effect.all(
      [
        Effect.tryPromise({
          try: () => session.call.answer(placed.answer),
          catch: failure("The provider's answer could not reach the device"),
        }).pipe(
          Effect.timeoutOrElse({
            duration: ANSWER_CALL_WAIT,
            orElse: () =>
              Effect.fail(
                new VoiceCallFailure({
                  message:
                    "Timed out delivering the provider's answer to the device.",
                }),
              ),
          }),
        ),
        openSideband({ session, callId: placed.callId, signals, leg }),
      ],
      { concurrency: "unbounded" },
    )
    yield* Effect.addFinalizer(() =>
      providerEnded
        ? Effect.void
        : send(LIVE_SESSION_CLOSE).pipe(Effect.ignore),
    )
    let spoken = false
    if (leg === FIRST_LEG)
      yield* Effect.sleep(GREETING_WAIT).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            spoken
              ? Effect.void
              : send(
                  session.dialect.context({
                    channel: "speakable",
                    text: greeting(session.name),
                  }),
                ),
          ),
        ),
        Effect.catch((error) =>
          Effect.sync(() => session.ports.log(error.message)),
        ),
        Effect.forkScoped,
      )
    let lastLine: string | undefined
    let heard = 0
    let hearing: { role: "user" | "assistant"; text: string } | undefined
    let unasked = ""
    let rolloverScheduled = false
    const seenDelegations = new Set<string>()
    const delegationGate = yield* Semaphore.make(MAX_CONCURRENT_DELEGATIONS)
    const remember = (turn: Turn) =>
      Effect.tryPromise({
        try: () => session.call.turn(turn),
        catch: failure("A turn of the call could not be recorded"),
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            recent.push(turn)
            if (recent.length > RECENT_TURNS) recent.shift()
          }),
        ),
      )
    const record = (
      role: "user" | "assistant",
      text: string,
      itemId: string | undefined,
    ) =>
      Effect.gen(function* () {
        if (!text.trim()) return
        heard += 1
        if (role === "assistant") lastLine = text
        yield* remember({
          speaker: role === "user" ? "person" : "call",
          itemId: itemId ?? `leg-${leg}-turn-${heard}`,
          text,
        })
      })
    const finishHearing = Effect.suspend(() => {
      const finished = hearing
      hearing = undefined
      return finished === undefined
        ? Effect.void
        : record(finished.role, finished.text, undefined)
    })
    const answerDelegation = (
      delegationId: string,
      channel: LiveChannel,
      text: string,
    ) => send(session.dialect.context({ delegationId, channel, text }))
    const delegate = (delegationId: string, request: string) =>
      Effect.gen(function* () {
        const tool = session.createTask
        if (tool === undefined)
          return yield* answerDelegation(
            delegationId,
            "speakable",
            "Nothing can be started from this call. Tell the person it cannot be done here.",
          )
        const args = {
          nodes: [
            {
              key: DELEGATED_COMPUTER_KEY,
              goal: { statement: request, details: null },
              forkTurns: RECENT_TURNS,
            },
          ],
        }
        const startedAt = yield* Clock.currentTimeMillis
        const ran = yield* Effect.tryPromise((signal) =>
          session.ports.callTool({
            name: tool.name,
            toolCallId: delegationId,
            arguments: args,
            signal,
          }),
        ).pipe(
          Effect.map(toolOutput),
          Effect.catch((cause) =>
            Effect.succeed({
              output: `The tool could not run: ${String(cause)}`,
              failed: true,
            }),
          ),
        )
        const endedAt = yield* Clock.currentTimeMillis
        const time = { start: startedAt, end: endedAt }
        yield* Effect.sync(() =>
          input.emit({
            type: "part.completed",
            eventID: makeTranscriptEventID(`voice-tool:${delegationId}`),
            turnID: makeTurnID(input.turn.turnId),
            itemID: makeItemID(`voice-tool:${delegationId}`),
            partID: makePartID(delegationId),
            final: {
              type: "tool",
              callID: delegationId,
              tool: tool.name,
              state: ran.failed
                ? { status: "error", input: args, error: ran.output, time }
                : {
                    status: "completed",
                    input: args,
                    output: ran.output,
                    time,
                  },
            },
            completedAt: makeIsoTimestamp(new Date(endedAt).toISOString()),
          }),
        )
        return yield* ran.failed
          ? answerDelegation(
              delegationId,
              "speakable",
              `The Task could not be started. ${ran.output}`,
            )
          : answerDelegation(
              delegationId,
              "commentary",
              "A Task is working on this. Its result will be handed into this call when it finishes; tell the person you will report back.",
            )
      }).pipe(delegationGate.withPermits(1), Effect.ignore, Effect.forkScoped)
    const renew = Effect.gen(function* () {
      yield* finishHearing
      const continuation = continuationText(recent)
      yield* Effect.tryPromise({
        try: () => session.call.continueInFreshSession(continuation),
        catch: failure("The call could not continue in a fresh session"),
      })
      return { kind: "renewed", continuation } satisfies LegEnd
    })
    const hangUp = Effect.gen(function* () {
      providerEnded = true
      yield* finishHearing
      yield* Effect.tryPromise({
        try: () => session.call.hangUp(),
        catch: failure("The end of the call could not be recorded"),
      })
      return { kind: "hung_up", lastLine } satisfies LegEnd
    })
    const handle = (
      signal: CallSignal,
    ): Effect.Effect<LegEnd | undefined, VoiceCallFailure, Scope.Scope> =>
      Effect.gen(function* () {
        if (signal.kind === "steer") {
          if (signal.steer.byPerson) spoken = true
          const sent = yield* send(
            session.dialect.context({
              channel: "speakable",
              text: signal.steer.byPerson
                ? `The person wrote: ${signal.steer.text}`
                : signal.steer.text,
            }),
          ).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )
          yield* Deferred.succeed(signal.taken, sent)
          return undefined
        }
        if (signal.leg !== leg) return undefined
        if (signal.kind === "closed") return yield* hangUp
        if (signal.kind === "rollover") return yield* renew
        const event = session.dialect.decode(signal.data)
        if (Option.isNone(event)) return undefined
        const received = event.value
        switch (received.kind) {
          case "started": {
            const now = yield* Clock.currentTimeMillis
            if (
              !rolloverScheduled &&
              received.expiresAt !== undefined &&
              Number.isFinite(received.expiresAt) &&
              received.expiresAt > now / 1000
            ) {
              rolloverScheduled = true
              const delaySeconds = Math.max(
                MIN_ROLLOVER_DELAY_SECONDS,
                received.expiresAt - ROLLOVER_MARGIN_SECONDS - now / 1000,
              )
              yield* Effect.sleep(`${delaySeconds} seconds`).pipe(
                Effect.andThen(Queue.offer(signals, { kind: "rollover", leg })),
                Effect.forkScoped,
              )
            }
            break
          }
          case "speaking":
            spoken = true
            break
          case "heard": {
            spoken = true
            if (received.role === "user")
              unasked = (unasked + received.text).slice(
                -MAX_TRANSCRIPT_BUFFER_CHARS,
              )
            if (received.whole) {
              if (received.role === "user")
                unasked = `${unasked} `.slice(-MAX_TRANSCRIPT_BUFFER_CHARS)
              yield* record(received.role, received.text, received.itemId)
              break
            }
            if (hearing !== undefined && hearing.role !== received.role)
              yield* finishHearing
            hearing = {
              role: received.role,
              text: ((hearing?.text ?? "") + received.text).slice(
                -MAX_TRANSCRIPT_BUFFER_CHARS,
              ),
            }
            break
          }
          case "delegation": {
            if (seenDelegations.has(received.id)) break
            seenDelegations.add(received.id)
            yield* finishHearing
            const request =
              received.request?.trim() || unasked.trim() || UNHEARD_REQUEST
            unasked = ""
            yield* delegate(received.id, request)
            break
          }
          case "closed":
            return yield* hangUp
          case "error":
            yield* Effect.sync(() =>
              session.ports.log(
                `The provider reported an error on the call: ${received.message}`,
              ),
            )
        }
        return undefined
      })
    const loop: Effect.Effect<LegEnd, VoiceCallFailure, Scope.Scope> =
      Queue.take(signals).pipe(
        Effect.flatMap(handle),
        Effect.flatMap((ended) =>
          ended === undefined
            ? Effect.suspend(() => loop)
            : Effect.succeed(ended),
        ),
      )
    return yield* loop
  }).pipe(Effect.scoped)
}

function stopCall(session: VoiceSession) {
  const live = session.live
  return live === undefined
    ? Promise.resolve()
    : Effect.runPromise(Fiber.interrupt(live.fiber))
}

export const openaiVoiceExecutor = Executor.make<VoiceSession>({
  id: OPENAI_VOICE_PROCESSOR_ID,
  name: "OpenAI voice",
  description:
    "Runs a live voice call: the device streams audio to OpenAI while the gateway holds the call's control connection.",
  version: OPENAI_VOICE_HARNESS_VERSION,
  open: (configuration, ports) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { call, model: transport } = ports
        if (call === undefined)
          return yield* new ExecutorRefusal({
            code: "not_a_call",
            message: "A voice call runs only as a live call.",
          })
        if (transport === undefined)
          return yield* new ExecutorRefusal({
            code: "login_not_held",
            message:
              "A voice call runs only with the person's login held by Outer.",
          })
        const model = Executor.modelOf(configuration).id
        const routeId = voiceRouteForModel(model)
        if (routeId === undefined)
          return yield* new ExecutorRefusal({
            code: "not_a_voice_model",
            message: `${model} is not a voice model.`,
          })
        if (configuration.route?.routeId !== routeId)
          return yield* new ExecutorRefusal({
            code: "login_not_connected",
            message: `${model} needs ${routeId === OPENAI_VOICE_CHATGPT_ROUTE_ID ? "the person's ChatGPT login" : "an OpenAI API key"} connected.`,
          })
        return {
          call,
          transport,
          routeId,
          dialect: liveDialect(routeId),
          model,
          voice: liveVoiceFor(model, configuration.callVoice),
          instructions: callInstructions(
            configuration.callName,
            configuration.systemPrompt,
          ),
          name: configuration.callName,
          createTask: configuration.tools.find(
            (tool) => tool.name === CREATE_TASK_TOOL,
          ),
          ports,
        } satisfies VoiceSession
      }),
    ),
  turn: (session, input, emit) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const signals = yield* Queue.bounded<CallSignal>(MAX_QUEUED_SIGNALS)
        const recent: Array<Turn> = []
        const call = (
          leg: number,
          opening: string,
        ): Effect.Effect<string | undefined, VoiceCallFailure> =>
          leg > MAX_VOICE_LEGS
            ? Effect.fail(
                new VoiceCallFailure({
                  message:
                    "The voice call reached its maximum session rollovers.",
                }),
              )
            : runLeg({
                session,
                turn: input,
                emit,
                signals,
                recent,
                leg,
                opening,
              }).pipe(
                Effect.flatMap((ended) =>
                  ended.kind === "hung_up"
                    ? Effect.succeed(ended.lastLine)
                    : call(
                        leg + 1,
                        within(
                          paragraphs([input.text, ended.continuation]),
                          OPENING_BYTES,
                        ),
                      ),
                ),
              )
        const fiber = yield* Effect.forkChild(
          call(FIRST_LEG, within(input.text, OPENING_BYTES)),
        )
        session.live = { signals, fiber }
        const exit = yield* Fiber.await(fiber)
        session.live = undefined
        if (Exit.isSuccess(exit))
          return Executor.settle.succeeded(exit.value ?? "The call ended.")
        if (Cause.hasInterruptsOnly(exit.cause))
          return Executor.settle.canceled("The call was stopped.")
        return Executor.settle.failed(
          Option.match(Cause.findErrorOption(exit.cause), {
            onNone: () => Cause.pretty(exit.cause),
            onSome: (error) => error.message,
          }),
        )
      }),
    ),
  steer: (session, steer) => {
    const live = session.live
    if (live === undefined) return Promise.resolve(false)
    return Effect.runPromise(
      Effect.gen(function* () {
        const taken = yield* Deferred.make<boolean>()
        yield* Queue.offer(live.signals, { kind: "steer", steer, taken })
        return yield* Effect.raceFirst(
          Deferred.await(taken),
          Fiber.await(live.fiber).pipe(Effect.as(false)),
        )
      }),
    )
  },
  interrupt: stopCall,
  close: stopCall,
})

import { Provider } from "@outer/authoring/runtime"
import {
  type RuntimeSchedulerProviderServiceApi,
  type SchedulerLatestOccurrenceRequest,
  SchedulerLatestOccurrenceRequestSchema,
  type SchedulerNextOccurrenceRequest,
  SchedulerNextOccurrenceRequestSchema,
  SchedulerProviderError,
  SchedulerProviderProtocol,
  type SchedulerSchedule,
  type SchedulerValidateRequest,
  SchedulerValidateRequestSchema,
} from "@outer/services/scheduler"
import { CronExpressionParser } from "cron-parser"
import { Effect, Schema } from "effect"

export const CRON_PROVIDER_ID = "cron"

const strictDecodeOptions = { onExcessProperty: "error" as const }
const decodeValidate = Schema.decodeUnknownSync(SchedulerValidateRequestSchema)
const decodeNext = Schema.decodeUnknownSync(
  SchedulerNextOccurrenceRequestSchema,
)
const decodeLatest = Schema.decodeUnknownSync(
  SchedulerLatestOccurrenceRequestSchema,
)

export function makeCronProvider(): RuntimeSchedulerProviderServiceApi {
  return {
    validate: (input) =>
      decodeRequest(decodeValidate, input).pipe(
        Effect.flatMap((request) =>
          Effect.try({
            try: () => {
              validateSchedule(request)
              return {
                valid: true as const,
                normalizedSchedule: normalizeSchedule(request.schedule),
                timezone: request.timezone,
              }
            },
            catch: (cause) => invalidSchedule(cause),
          }),
        ),
      ),
    nextOccurrence: (input) =>
      decodeRequest(decodeNext, input).pipe(
        Effect.flatMap((request) =>
          Effect.try({
            try: () => ({ at: nextOccurrence(request) }),
            catch: (cause) => invalidSchedule(cause),
          }),
        ),
      ),
    latestOccurrence: (input) =>
      decodeRequest(decodeLatest, input).pipe(
        Effect.flatMap((request) =>
          Effect.try({
            try: () => ({ at: latestOccurrence(request) }),
            catch: (cause) => invalidSchedule(cause),
          }),
        ),
      ),
  }
}

export const cronProvider = Provider.make({
  ...SchedulerProviderProtocol.provide(() => makeCronProvider()),
  id: CRON_PROVIDER_ID,
  displayName: "Cron",
  description:
    "Computes once, interval, and timezone-aware cron times for Task schedule triggers.",
  enabledByDefault: true,
  scope: "user",
  spaceImport: false,
})

function nextOccurrence(request: SchedulerNextOccurrenceRequest) {
  validateSchedule(request)
  const afterMs = Date.parse(request.after)
  switch (request.schedule.kind) {
    case "once":
      return Date.parse(request.schedule.at) > afterMs
        ? request.schedule.at
        : null
    case "interval": {
      const anchorMs = Date.parse(request.schedule.anchorAt)
      const ordinal = Math.max(
        0,
        Math.floor((afterMs - anchorMs) / request.schedule.everyMs) + 1,
      )
      return new Date(
        anchorMs + ordinal * request.schedule.everyMs,
      ).toISOString()
    }
    case "cron": {
      const expression = CronExpressionParser.parse(
        request.schedule.expression,
        { currentDate: new Date(afterMs), tz: request.timezone },
      )
      try {
        const candidate = expression.next()
        return expression.includesDate(candidate)
          ? candidate.toISOString()
          : null
      } catch {
        return null
      }
    }
  }
  return null
}

function latestOccurrence(request: SchedulerLatestOccurrenceRequest) {
  validateSchedule(request)
  const afterMs = Date.parse(request.after)
  const atOrBeforeMs = Date.parse(request.atOrBefore)
  const within = (occurrenceMs: number) =>
    occurrenceMs > afterMs && occurrenceMs <= atOrBeforeMs
      ? new Date(occurrenceMs).toISOString()
      : null
  switch (request.schedule.kind) {
    case "once":
      return within(Date.parse(request.schedule.at))
    case "interval": {
      const anchorMs = Date.parse(request.schedule.anchorAt)
      if (atOrBeforeMs < anchorMs) return null
      const ordinal = Math.floor(
        (atOrBeforeMs - anchorMs) / request.schedule.everyMs,
      )
      return within(anchorMs + ordinal * request.schedule.everyMs)
    }
    case "cron": {
      const expression = CronExpressionParser.parse(
        request.schedule.expression,
        {
          currentDate: new Date(atOrBeforeMs + 1),
          startDate: new Date(afterMs + 1),
          tz: request.timezone,
        },
      )
      try {
        const candidate = expression.prev()
        return expression.includesDate(candidate)
          ? within(candidate.getTime())
          : null
      } catch {
        return null
      }
    }
  }
  return null
}

function validateSchedule(input: SchedulerValidateRequest) {
  if (input.schedule.kind === "cron") {
    const expression = CronExpressionParser.parse(input.schedule.expression, {
      currentDate: "2026-01-01T00:00:00.000Z",
      tz: input.timezone,
    })
    const first = expression.next()
    if (!expression.includesDate(first))
      throw new Error(
        `Cron schedule "${input.schedule.expression}" never matches a valid calendar date.`,
      )
  }
}

function normalizeSchedule(schedule: SchedulerSchedule): SchedulerSchedule {
  return schedule.kind === "cron"
    ? { ...schedule, expression: schedule.expression.trim() }
    : schedule
}

function decodeRequest<A>(
  decode: (value: unknown, options?: typeof strictDecodeOptions) => A,
  value:
    | SchedulerValidateRequest
    | SchedulerNextOccurrenceRequest
    | SchedulerLatestOccurrenceRequest,
) {
  return Effect.try({
    try: () => decode(value, strictDecodeOptions),
    catch: (cause) => invalidSchedule(cause),
  })
}

function invalidSchedule(cause: unknown) {
  return new SchedulerProviderError({
    code: "invalid_schedule",
    message: "Calendar schedule request is invalid.",
    cause,
  })
}

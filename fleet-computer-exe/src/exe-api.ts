import { Data, Effect, Redacted, Schema } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http"

export const EXE_API_ORIGIN = "https://exe.dev"

export class ExeApiRefused extends Data.TaggedError("ExeApiRefused")<{
  readonly status: number
  readonly verb: string
  readonly reason: string | null
}> {}

const EXE_REFUSAL_REASON_CHARACTERS = 300
const ExeRefusalBodySchema = Schema.fromJsonString(
  Schema.Struct({ error: Schema.String }),
)

const refusalReason = (response: HttpClientResponse.HttpClientResponse) =>
  response.text.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ExeRefusalBodySchema)),
    Effect.map(({ error }) => {
      const line = error.replace(/\s+/gu, " ").trim()
      return line === "" ? null : line.slice(0, EXE_REFUSAL_REASON_CHARACTERS)
    }),
    Effect.orElseSucceed(() => null),
  )

export class ExeApiUnreachable extends Data.TaggedError("ExeApiUnreachable")<{
  readonly verb: string
  readonly cause: unknown
}> {}

export type ExeApiError = ExeApiRefused | ExeApiUnreachable

export const exeArgument = (value: string) =>
  `'${value.replaceAll("'", "'\\''")}'`

export const exeAsRoot = (command: string) =>
  `sh -c ${exeArgument('if [ "$(id -u)" -eq 0 ] || [ "$(uname -s)" != Linux ]; then exec sh -c "$1"; else exec sudo -n sh -c "$1"; fi')} outer-root ${exeArgument(command)}`

const ExeVmSchema = Schema.Struct({
  vm_name: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  region: Schema.NonEmptyString,
  tags: Schema.optional(Schema.Array(Schema.String)),
  allocated_cpus: Schema.optional(Schema.Number),
  memory_capacity_bytes: Schema.optional(Schema.Number),
  disk_capacity_bytes: Schema.optional(Schema.Number),
})
export type ExeVm = {
  readonly vm_name: string
  readonly status: string
  readonly region: string
  readonly tags: ReadonlyArray<string>
  readonly allocated_cpus?: number | undefined
  readonly memory_capacity_bytes?: number | undefined
  readonly disk_capacity_bytes?: number | undefined
}

const ExeCensusSchema = Schema.Struct({ vms: Schema.Array(ExeVmSchema) })

export type ExeApi = {
  readonly text: (command: string) => Effect.Effect<string, ExeApiError>
  readonly json: <A, I>(
    command: string,
    schema: Schema.Codec<A, I>,
  ) => Effect.Effect<A, ExeApiError>
  readonly census: Effect.Effect<ReadonlyArray<ExeVm>, ExeApiError>
}

export const makeExeApi = (token: Redacted.Redacted, origin: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const endpoint = new URL("/exec", origin).href
    const exchange = <A, E>(
      command: string,
      read: (
        response: HttpClientResponse.HttpClientResponse,
      ) => Effect.Effect<A, E>,
    ): Effect.Effect<A, ExeApiError> => {
      const verb = command.split(" ", 1)[0] ?? command
      return http
        .execute(
          HttpClientRequest.post(endpoint).pipe(
            HttpClientRequest.setHeader(
              "Authorization",
              `Bearer ${Redacted.value(token)}`,
            ),
            HttpClientRequest.bodyText(command),
          ),
        )
        .pipe(
          Effect.mapError((cause) => new ExeApiUnreachable({ verb, cause })),
          Effect.flatMap(
            (response): Effect.Effect<A, ExeApiError> =>
              response.status < 200 || response.status >= 300
                ? refusalReason(response).pipe(
                    Effect.flatMap((reason) =>
                      Effect.fail(
                        new ExeApiRefused({
                          status: response.status,
                          verb,
                          reason,
                        }),
                      ),
                    ),
                  )
                : read(response).pipe(
                    Effect.mapError(
                      (cause) => new ExeApiUnreachable({ verb, cause }),
                    ),
                  ),
          ),
          Effect.timeoutOrElse({
            duration: "35 seconds",
            orElse: () =>
              Effect.fail(new ExeApiUnreachable({ verb, cause: "timed out" })),
          }),
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: "manual",
          }),
        )
    }
    const text = (command: string) =>
      exchange(command, (response) => response.text)
    const json = <A, I>(command: string, schema: Schema.Codec<A, I>) =>
      exchange(command, (response) =>
        response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema))),
      )
    const census = json("ls -l --json", ExeCensusSchema).pipe(
      Effect.retry({
        times: 2,
        while: (failure) => failure._tag === "ExeApiUnreachable",
      }),
      Effect.map((decoded) =>
        decoded.vms.map((vm): ExeVm => ({ ...vm, tags: vm.tags ?? [] })),
      ),
    )
    const api: ExeApi = { text, json, census }
    return api
  })

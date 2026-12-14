import { PlaceError, placeError } from "@outer/services/place"
import { Clock, Data, Duration, Effect, Option, Schema } from "effect"

export type SmolCloudClientConfig = {
  readonly baseUrl: string
  readonly apiKey: string
}

export class SmolCloudApiError extends Data.TaggedError("SmolCloudApiError")<{
  readonly message: string
  readonly status: number | null
  readonly code: string | null
  readonly retryable: boolean
  readonly retryAfterMs: number | null
  readonly cause?: unknown
}> {}

const SmolAccountInfoSchema = Schema.Struct({
  tenantId: Schema.String,
  status: Schema.String,
  effectiveMaxCpus: Schema.Number,
  effectiveMaxMemoryMb: Schema.Number,
  effectiveMaxDiskGb: Schema.Number,
  effectiveMaxMachines: Schema.Number,
  effectiveMaxConcurrentMachines: Schema.Number,
  runningMachines: Schema.Number,
})

const SmolMachinePortSchema = Schema.Struct({
  port: Schema.Number,
  hostPort: Schema.optional(Schema.NullOr(Schema.Number)),
})

const SmolMachineResourcesSchema = Schema.Struct({
  cpus: Schema.optional(Schema.Number),
  memoryMb: Schema.optional(Schema.Number),
  diskGb: Schema.optional(Schema.NullOr(Schema.Number)),
})

const SmolMachineNetworkSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("open") }),
  Schema.Struct({ mode: Schema.Literal("blocked") }),
  Schema.Struct({
    mode: Schema.Literal("allowCidrs"),
    cidrs: Schema.optional(Schema.Array(Schema.String)),
    hosts: Schema.optional(Schema.Array(Schema.String)),
  }),
])
type SmolMachineNetwork = Schema.Schema.Type<typeof SmolMachineNetworkSchema>

const SmolMachineInfoSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  ready: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  branchable: Schema.optional(Schema.Boolean),
  labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  ports: Schema.optional(Schema.Array(SmolMachinePortSchema)),
  resources: SmolMachineResourcesSchema,
  arch: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
})

const SmolMachineExecResponseSchema = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.Number,
  durationMs: Schema.Number,
  machineId: Schema.String,
  stdoutB64: Schema.optional(Schema.String),
  stderrB64: Schema.optional(Schema.String),
})

const SmolMachineMetricsSchema = Schema.Struct({
  machineId: Schema.String,
  at: Schema.String,
  state: Schema.String,
  vcpus: Schema.Number,
  memoryLimitMb: Schema.Number,
  memoryMb: Schema.optional(Schema.NullOr(Schema.Number)),
  rssMb: Schema.optional(Schema.NullOr(Schema.Number)),
  cpuMillis: Schema.optional(Schema.NullOr(Schema.Number)),
})

const SmolWsTicketResponseSchema = Schema.Struct({
  ticket: Schema.String,
  expiresInSeconds: Schema.Number,
})

const ErrorResponseSchema = Schema.Struct({
  code: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  retryable: Schema.optional(Schema.Boolean),
})

type CreateSmolMachineRequest = {
  readonly name?: string
  readonly source: {
    readonly type: "image"
    readonly reference: string
    readonly arch?: "amd64" | "arm64"
  }
  readonly resources?: {
    readonly cpus: number
    readonly memoryMb: number
    readonly diskGb: number
  }
  readonly ports?: ReadonlyArray<{ readonly port: number }>
  readonly network?: SmolMachineNetwork
  readonly branchable?: boolean
  readonly public?: boolean
  readonly command?: ReadonlyArray<string> | string
  readonly env?: Readonly<Record<string, string>>
  readonly ephemeral?: boolean
  readonly labels?: Readonly<Record<string, string>>
  readonly start?: boolean
  readonly waitReady?: boolean
  readonly autoStopSeconds?: number | null
  readonly idleAction?: "stop" | "pause"
  readonly ttlSeconds?: number | null
  readonly workdir?: string
}

type ForkSmolMachineRequest = {
  readonly name: string
  readonly branchable?: boolean
  readonly freezeSource?: boolean
  readonly keepMachineId?: boolean
  readonly labels?: Readonly<Record<string, string>>
  readonly ports?: ReadonlyArray<{ readonly port: number }>
  readonly waitForCapacitySeconds?: number
}

type ExecSmolMachineRequest = {
  readonly command: ReadonlyArray<string> | string
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string
  readonly background?: boolean
  readonly timeoutSeconds?: number
  readonly user?: string
}

type SmolRequestBody =
  | CreateSmolMachineRequest
  | ForkSmolMachineRequest
  | ExecSmolMachineRequest
  | SmolMachineNetwork
  | { readonly labels: Readonly<Record<string, string | null>> }

type SmolRawOptions = {
  body?: BodyInit
  headers: Readonly<Record<string, string>>
  timeoutMs?: number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const UPLOAD_REQUEST_TIMEOUT_MS = 180_000
const DEFAULT_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024
const MIN_UPLOAD_CHUNK_BYTES = 1024 * 1024
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504])
let chunkUploadSequence = 0

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null || header.trim() === "") return null
  const seconds = Number(header.trim())
  if (!Number.isFinite(seconds) || seconds < 0) return null
  return Math.min(30_000, Math.round(seconds * 1_000))
}

function encodeGuestRelativePath(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

function errorFromResponse(
  response: Response,
  text: string,
): SmolCloudApiError {
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"))
  try {
    const parsed = Schema.decodeUnknownOption(ErrorResponseSchema)(
      JSON.parse(text),
    )
    if (Option.isSome(parsed)) {
      const problem = parsed.value
      const retryable =
        problem.retryable ?? TRANSIENT_STATUSES.has(response.status)
      return new SmolCloudApiError({
        message:
          problem.detail ??
          problem.title ??
          `Smol Machines returned HTTP ${String(response.status)}.`,
        status: response.status,
        code: problem.code ?? null,
        retryable,
        retryAfterMs,
      })
    }
  } catch {
    return new SmolCloudApiError({
      message:
        text.trim() ||
        `Smol Machines returned HTTP ${String(response.status)}.`,
      status: response.status,
      code: null,
      retryable: TRANSIENT_STATUSES.has(response.status),
      retryAfterMs,
    })
  }
  return new SmolCloudApiError({
    message:
      text.trim() || `Smol Machines returned HTTP ${String(response.status)}.`,
    status: response.status,
    code: null,
    retryable: TRANSIENT_STATUSES.has(response.status),
    retryAfterMs,
  })
}

export function placeErrorFromSmolCloud(
  prefix: string,
  error: SmolCloudApiError | PlaceError,
): PlaceError {
  if (error instanceof PlaceError) return error
  if (error.status === 401 || error.status === 403)
    return placeError({
      code: "provider_unavailable",
      message: `${prefix}: ${error.message}`,
      retryable: false,
      cause: error,
    })
  if (error.code === "insufficient_capacity")
    return placeError({
      code: "resource_exhausted",
      message: `${prefix}: ${error.message}`,
      retryable: true,
      cause: error,
    })
  if (error.status === 404)
    return placeError({
      code: "shutdown",
      message: `${prefix}: ${error.message}`,
      retryable: false,
      cause: error,
    })
  return placeError({
    code: "provider_unavailable",
    message: `${prefix}: ${error.message}`,
    retryable: error.retryable,
    cause: error,
  })
}

export function makeSmolCloudClient(config: SmolCloudClientConfig) {
  const baseUrl = config.baseUrl.replace(/\/+$/u, "")

  const requestRaw = (
    method: string,
    pathAndQuery: string,
    options?: {
      readonly body?: BodyInit
      readonly headers?: Readonly<Record<string, string>>
      readonly timeoutMs?: number
    },
  ) =>
    Effect.tryPromise({
      try: async () => {
        const headers = new Headers(options?.headers)
        headers.set("authorization", `Bearer ${config.apiKey}`)
        const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
        const response = await fetch(`${baseUrl}${pathAndQuery}`, {
          method,
          headers,
          ...(options?.body === undefined ? {} : { body: options.body }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) {
          const text = await response.text().catch(() => "")
          throw errorFromResponse(response, text)
        }
        return response
      },
      catch: (cause) =>
        cause instanceof SmolCloudApiError
          ? cause
          : new SmolCloudApiError({
              message: cause instanceof Error ? cause.message : String(cause),
              status: null,
              code: null,
              retryable: true,
              retryAfterMs: null,
              cause,
            }),
    })

  const requestJson = <A, I>(
    method: string,
    pathAndQuery: string,
    schema: Schema.Codec<A, I>,
    body?: SmolRequestBody,
    timeoutMs?: number,
  ) => {
    const rawOptions: SmolRawOptions = {
      headers:
        body === undefined
          ? { accept: "application/json" }
          : { accept: "application/json", "content-type": "application/json" },
    }
    if (body !== undefined) rawOptions.body = JSON.stringify(body)
    if (timeoutMs !== undefined) rawOptions.timeoutMs = timeoutMs
    return requestRaw(method, pathAndQuery, rawOptions).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.json(),
          catch: (cause) =>
            new SmolCloudApiError({
              message: "Smol Machines returned unreadable JSON.",
              status: response.status,
              code: null,
              retryable: false,
              retryAfterMs: null,
              cause,
            }),
        }),
      ),
      Effect.flatMap((json) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(
          Effect.mapError(
            (cause) =>
              new SmolCloudApiError({
                message: `Smol Machines response did not match schema: ${cause.message}`,
                status: 200,
                code: null,
                retryable: false,
                retryAfterMs: null,
                cause,
              }),
          ),
        ),
      ),
    )
  }

  const getAccount = () =>
    requestJson("GET", "/v1/account", SmolAccountInfoSchema)

  const getMachine = (machineId: string) =>
    requestJson(
      "GET",
      `/v1/machines/${encodeURIComponent(machineId)}`,
      SmolMachineInfoSchema,
    )

  const listMachines = (filter?: {
    readonly labels?: Readonly<Record<string, string>>
    readonly name?: string
  }) => {
    const query = new URLSearchParams()
    if (filter?.name !== undefined) query.set("name", filter.name)
    if (filter?.labels !== undefined) {
      for (const [key, value] of Object.entries(filter.labels))
        query.append("label", `${key}=${value}`)
    }
    const suffix = query.toString()
    return requestJson(
      "GET",
      suffix === "" ? "/v1/machines" : `/v1/machines?${suffix}`,
      Schema.Array(SmolMachineInfoSchema),
    )
  }

  const createMachine = (body: CreateSmolMachineRequest) =>
    requestJson(
      "POST",
      "/v1/machines",
      SmolMachineInfoSchema,
      body,
      UPLOAD_REQUEST_TIMEOUT_MS,
    )

  const startMachine = (machineId: string, waitReady = false) =>
    requestJson(
      "POST",
      `/v1/machines/${encodeURIComponent(machineId)}/start?waitReady=${String(waitReady)}`,
      SmolMachineInfoSchema,
    )

  const stopMachine = (machineId: string) =>
    requestJson(
      "POST",
      `/v1/machines/${encodeURIComponent(machineId)}/stop`,
      SmolMachineInfoSchema,
    )

  const pauseMachine = (machineId: string) =>
    requestJson(
      "POST",
      `/v1/machines/${encodeURIComponent(machineId)}/pause`,
      SmolMachineInfoSchema,
    )

  const resumeMachine = (machineId: string) =>
    requestJson(
      "POST",
      `/v1/machines/${encodeURIComponent(machineId)}/resume`,
      SmolMachineInfoSchema,
    )

  const deleteMachine = (machineId: string) =>
    requestRaw("DELETE", `/v1/machines/${encodeURIComponent(machineId)}`).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.void,
      ),
    )

  const updateNetwork = (machineId: string, network: SmolMachineNetwork) =>
    requestJson(
      "PUT",
      `/v1/machines/${encodeURIComponent(machineId)}/network`,
      SmolMachineInfoSchema,
      network,
    )

  const updateLabels = (
    machineId: string,
    labels: Readonly<Record<string, string | null>>,
  ) =>
    requestJson(
      "PATCH",
      `/v1/machines/${encodeURIComponent(machineId)}/labels`,
      SmolMachineInfoSchema,
      { labels },
    )

  const putFileOnce = (
    machineId: string,
    relativePath: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: {
      readonly mode: string
      readonly uid?: number
      readonly gid?: number
    },
  ) => {
    const query = new URLSearchParams({
      mode: options.mode,
      uid: String(options.uid ?? 0),
      gid: String(options.gid ?? 0),
    })
    return requestRaw(
      "PUT",
      `/v1/machines/${encodeURIComponent(machineId)}/files/${encodeGuestRelativePath(relativePath)}?${query.toString()}`,
      {
        body: bytes,
        headers: { "content-type": "application/octet-stream" },
        timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
      },
    ).pipe(Effect.asVoid)
  }

  const execCommand = (
    machineId: string,
    body: ExecSmolMachineRequest,
    options?: { readonly retryWhileBooting?: boolean },
  ) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + 45_000
      for (;;) {
        const result = yield* requestJson(
          "POST",
          `/v1/machines/${encodeURIComponent(machineId)}/exec`,
          SmolMachineExecResponseSchema,
          body,
          UPLOAD_REQUEST_TIMEOUT_MS,
        ).pipe(Effect.result)
        if (result._tag === "Success") return result.success
        const error = result.failure
        const retryableBoot =
          options?.retryWhileBooting === true &&
          (error.retryable || error.status === 409 || error.status === 503)
        const now = yield* Clock.currentTimeMillis
        if (!retryableBoot || now >= deadline) return yield* Effect.fail(error)
        yield* Effect.sleep(Duration.millis(error.retryAfterMs ?? 300))
      }
    })

  const putFileRetried = (
    machineId: string,
    relativePath: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: {
      readonly mode: string
      readonly uid?: number
      readonly gid?: number
    },
  ) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + 45_000
      const attempt = (): Effect.Effect<void, SmolCloudApiError> =>
        putFileOnce(machineId, relativePath, bytes, options).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const retryableBoot =
                error.retryable || error.status === 409 || error.status === 503
              const now = yield* Clock.currentTimeMillis
              if (!retryableBoot || now >= deadline) {
                return yield* Effect.fail(error)
              }
              yield* Effect.sleep(Duration.millis(error.retryAfterMs ?? 300))
              return yield* attempt()
            }),
          ),
        )
      yield* attempt()
    })

  const putFileChunked = (
    machineId: string,
    cleanRel: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: {
      readonly mode: string
      readonly uid?: number
      readonly gid?: number
    },
    initialChunkBytes: number,
  ) =>
    Effect.gen(function* () {
      if (!/^[0-7]{3,4}$/u.test(options.mode)) {
        return yield* Effect.fail(
          new SmolCloudApiError({
            message: `Invalid file mode ${options.mode} for chunked upload.`,
            status: 400,
            code: "invalid_mode",
            retryable: false,
            retryAfterMs: null,
          }),
        ).pipe(Effect.asVoid)
      }
      const targetAbs = `/${cleanRel}`
      const lastSlash = targetAbs.lastIndexOf("/")
      const parentAbs = lastSlash <= 0 ? "/" : targetAbs.slice(0, lastSlash)
      const uid = Math.max(0, Math.trunc(options.uid ?? 0))
      const gid = Math.max(0, Math.trunc(options.gid ?? 0))
      let chunkSize = Math.max(MIN_UPLOAD_CHUNK_BYTES, initialChunkBytes)
      for (;;) {
        chunkUploadSequence += 1
        const uploadId = `${String(Date.now())}-${String(chunkUploadSequence)}`
        const tmpDirRel = `var/tmp/.outer-upload-${uploadId}`
        const tmpDirAbs = `/${tmpDirRel}`
        const tmpTargetAbs = `${targetAbs}.uploading.${uploadId}`
        const cleanupTmp = execCommand(
          machineId,
          {
            command: [
              "/bin/sh",
              "-c",
              `rm -rf ${shellQuote(tmpDirAbs)} ${shellQuote(tmpTargetAbs)}`,
            ],
          },
          { retryWhileBooting: true },
        ).pipe(Effect.ignore)
        const uploadAttempt = Effect.gen(function* () {
          let index = 0
          for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
            const end = Math.min(bytes.byteLength, offset + chunkSize)
            const chunk = bytes.slice(offset, end)
            const partRel = `${tmpDirRel}/part-${String(index).padStart(6, "0")}`
            yield* putFileRetried(machineId, partRel, chunk, {
              mode: "600",
              uid: 0,
              gid: 0,
            })
            index += 1
          }
          const assembleRes = yield* execCommand(
            machineId,
            {
              command: [
                "/bin/sh",
                "-c",
                [
                  "set -e",
                  `mkdir -p ${shellQuote(parentAbs)}`,
                  `cat ${shellQuote(tmpDirAbs)}/part-* > ${shellQuote(tmpTargetAbs)}`,
                  `chmod ${options.mode} ${shellQuote(tmpTargetAbs)}`,
                  `chown ${String(uid)}:${String(gid)} ${shellQuote(tmpTargetAbs)}`,
                  `mv -f ${shellQuote(tmpTargetAbs)} ${shellQuote(targetAbs)}`,
                  `rm -rf ${shellQuote(tmpDirAbs)}`,
                ].join("\n"),
              ],
            },
            { retryWhileBooting: true },
          )
          if (assembleRes.exitCode !== 0) {
            yield* Effect.fail(
              new SmolCloudApiError({
                message:
                  assembleRes.stderr.trim() ||
                  assembleRes.stdout.trim() ||
                  `Failed to assemble uploaded file ${targetAbs} (exit ${String(assembleRes.exitCode)}).`,
                status: null,
                code: "chunk_assemble_failed",
                retryable: false,
                retryAfterMs: null,
              }),
            )
          }
        }).pipe(Effect.onError(() => cleanupTmp))
        const result = yield* uploadAttempt.pipe(Effect.result)
        if (result._tag === "Success") return undefined
        const failure = result.failure
        if (failure.status === 413 && chunkSize > MIN_UPLOAD_CHUNK_BYTES) {
          chunkSize = Math.max(
            MIN_UPLOAD_CHUNK_BYTES,
            Math.floor(chunkSize / 2),
          )
          continue
        }
        return yield* Effect.fail(failure).pipe(Effect.asVoid)
      }
    })

  const putFile = (
    machineId: string,
    relativePath: string,
    bytes: Uint8Array<ArrayBuffer>,
    options: {
      readonly mode: string
      readonly uid?: number
      readonly gid?: number
    },
  ) =>
    Effect.gen(function* () {
      const cleanRel = relativePath.replace(/^\/+/u, "")
      if (cleanRel === "") {
        return yield* Effect.fail(
          new SmolCloudApiError({
            message: "Guest file upload path must not be empty.",
            status: 400,
            code: "invalid_path",
            retryable: false,
            retryAfterMs: null,
          }),
        ).pipe(Effect.asVoid)
      }
      if (bytes.byteLength > DEFAULT_UPLOAD_CHUNK_BYTES) {
        return yield* putFileChunked(
          machineId,
          cleanRel,
          bytes,
          options,
          DEFAULT_UPLOAD_CHUNK_BYTES,
        )
      }
      const single = yield* putFileRetried(
        machineId,
        cleanRel,
        bytes,
        options,
      ).pipe(Effect.result)
      if (single._tag === "Success") return undefined
      if (
        single.failure.status === 413 &&
        bytes.byteLength > MIN_UPLOAD_CHUNK_BYTES
      ) {
        return yield* putFileChunked(
          machineId,
          cleanRel,
          bytes,
          options,
          Math.max(MIN_UPLOAD_CHUNK_BYTES, Math.floor(bytes.byteLength / 2)),
        )
      }
      return yield* Effect.fail(single.failure).pipe(Effect.asVoid)
    })

  const branchMachine = (machineId: string, body: ForkSmolMachineRequest) =>
    requestJson(
      "POST",
      `/v1/machines/${encodeURIComponent(machineId)}/branches`,
      SmolMachineInfoSchema,
      body,
      UPLOAD_REQUEST_TIMEOUT_MS,
    )

  const getMetrics = (machineId: string) =>
    requestJson(
      "GET",
      `/v1/machines/${encodeURIComponent(machineId)}/metrics`,
      SmolMachineMetricsSchema,
    )

  const createWsTicket = () =>
    requestJson("POST", "/v1/auth/ws-ticket", SmolWsTicketResponseSchema)

  const waitUntilReady = (
    machineId: string,
    timeoutMs: number,
    options?: { readonly requirePortReady?: boolean },
  ) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
      const requirePortReady = options?.requirePortReady === true
      for (;;) {
        const machine = yield* getMachine(machineId)
        if (machine.state === "error")
          return yield* Effect.fail(
            new SmolCloudApiError({
              message:
                machine.error ?? `Machine ${machineId} entered an error state.`,
              status: 500,
              code: "machine_error",
              retryable: false,
              retryAfterMs: null,
            }),
          )
        if (machine.state === "stopped" || machine.state === "deleted")
          return yield* Effect.fail(
            new SmolCloudApiError({
              message: `Machine ${machineId} stopped (${machine.state}) before becoming ready.`,
              status: 409,
              code: "machine_stopped",
              retryable: false,
              retryAfterMs: null,
            }),
          )
        if (
          machine.state === "started" &&
          (!requirePortReady || machine.ready === true)
        )
          return machine
        const now = yield* Clock.currentTimeMillis
        if (now >= deadline)
          return yield* Effect.fail(
            new SmolCloudApiError({
              message: `Timed out waiting for machine ${machineId} to become ready.`,
              status: 504,
              code: "timeout",
              retryable: true,
              retryAfterMs: null,
            }),
          )
        yield* Effect.sleep(Duration.millis(250))
      }
    })

  return {
    baseUrl,
    getAccount,
    getMachine,
    listMachines,
    createMachine,
    startMachine,
    stopMachine,
    pauseMachine,
    resumeMachine,
    deleteMachine,
    updateNetwork,
    updateLabels,
    putFile,
    execCommand,
    branchMachine,
    getMetrics,
    createWsTicket,
    waitUntilReady,
  }
}

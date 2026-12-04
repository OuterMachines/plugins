import { Clock, Effect, Ref, Schema } from "effect"
import type {
  AppleVirtualizationBrokerClientError,
  AppleVirtualizationBrokerSessionApi,
} from "#apple-virtualization/broker-client"
import type { AppleVirtualizationHelperAttestationServiceApi } from "#apple-virtualization/helper-attestation"
import {
  APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
  type AppleVirtualizationBrokerObservation,
  type AppleVirtualizationBrokerOperation,
  type AppleVirtualizationBrokerOperationKind,
  type AppleVirtualizationPackCacheDisk,
  type AppleVirtualizationBrokerRefusalCode,
  type AppleVirtualizationBrokerRequest,
  type AppleVirtualizationBrokerResourceSample,
  type AppleVirtualizationBrokerResponse,
  AppleVirtualizationBrokerRefusalCodeSchema,
  AppleVirtualizationGatewayCommitmentSchema,
  AppleVirtualizationMachineBindingSchema,
  AppleVirtualizationTaskPlaceBindingSchema,
  VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION,
} from "#apple-virtualization/helper-protocol"
import { awaitAppleVirtualizationSeal } from "#apple-virtualization/pack-cache"
import * as Crypto from "@outer/utils/crypto"

export const AppleVirtualizationMachineIdentitySchema =
  AppleVirtualizationMachineBindingSchema

export type AppleVirtualizationMachineIdentity = Schema.Schema.Type<
  typeof AppleVirtualizationMachineIdentitySchema
>

export const AppleVirtualizationPlaceBindingsSchema = Schema.Struct({
  place: AppleVirtualizationTaskPlaceBindingSchema,
  machine: AppleVirtualizationMachineIdentitySchema,
  gatewayCommitment: AppleVirtualizationGatewayCommitmentSchema,
})

export type AppleVirtualizationPlaceBindings = Schema.Schema.Type<
  typeof AppleVirtualizationPlaceBindingsSchema
>

export type AppleVirtualizationLifecycleBoundaryValue = Schema.Schema.Type<
  typeof Schema.Unknown
>

export const APPLE_VIRTUALIZATION_REQUEST_LIFETIME_MS = 10_000

export class AppleVirtualizationLifecycleError extends Schema.TaggedError<AppleVirtualizationLifecycleError>()(
  "AppleVirtualizationLifecycleError",
  {
    code: Schema.Union([
      AppleVirtualizationBrokerRefusalCodeSchema,
      Schema.Literals([
        "broker_failed",
        "client_failed",
        "attestation_refused",
      ]),
    ]),
    operation: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export interface AppleVirtualizationPlaceApi {
  readonly preflight: Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
  readonly allocate: Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
  readonly exportPackCache: (input: {
    readonly attemptRef: string
    readonly stagingRef: string
    readonly publishedRef: string
  }) => Effect.Effect<
    AppleVirtualizationPackCacheDisk,
    AppleVirtualizationLifecycleError
  >
  readonly quiesce: (
    attemptRef: string,
  ) => Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
  readonly observe: Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
  readonly sample: Effect.Effect<
    AppleVirtualizationBrokerResourceSample,
    AppleVirtualizationLifecycleError
  >
  readonly release: Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
  readonly recover: Effect.Effect<
    AppleVirtualizationBrokerObservation,
    AppleVirtualizationLifecycleError
  >
}

const decodeBindings = Schema.decodeUnknownEffect(
  AppleVirtualizationPlaceBindingsSchema,
  { onExcessProperty: "error" },
)

function lifecycleError(
  code: AppleVirtualizationLifecycleError["code"],
  operation: AppleVirtualizationBrokerOperationKind,
  message: string,
  retryable = false,
) {
  return new AppleVirtualizationLifecycleError({
    code,
    operation,
    message,
    retryable,
  })
}

function refusalCode(code: string): AppleVirtualizationBrokerRefusalCode {
  return Schema.is(AppleVirtualizationBrokerRefusalCodeSchema)(code)
    ? code
    : "broker_implementation_unavailable"
}

export function makeAppleVirtualizationPlace(input: {
  readonly session: AppleVirtualizationBrokerSessionApi
  readonly bindings: AppleVirtualizationLifecycleBoundaryValue
  readonly helperObservation: AppleVirtualizationLifecycleBoundaryValue
  readonly observeHelper?: Effect.Effect<
    AppleVirtualizationLifecycleBoundaryValue,
    Error
  >
  readonly attestation: AppleVirtualizationHelperAttestationServiceApi
  readonly packCacheRef?: string
}): Effect.Effect<
  AppleVirtualizationPlaceApi,
  AppleVirtualizationLifecycleError,
  Crypto.Crypto
> {
  return Effect.gen(function* () {
    const bindings = yield* decodeBindings(input.bindings).pipe(
      Effect.mapError(() =>
        lifecycleError(
          "attestation_refused",
          "preflight",
          "Apple Virtualization place bindings failed strict decoding.",
        ),
      ),
    )
    const crypto = yield* Crypto.Crypto
    const counter = yield* Ref.make(0)

    const bind = (
      operation: AppleVirtualizationBrokerOperation,
    ): Effect.Effect<
      AppleVirtualizationBrokerRequest,
      AppleVirtualizationLifecycleError
    > =>
      Effect.gen(function* () {
        const helperObservation = input.observeHelper
          ? yield* input.observeHelper.pipe(
              Effect.mapError((error) =>
                lifecycleError(
                  "attestation_refused",
                  operation._tag,
                  error.message,
                ),
              ),
            )
          : input.helperObservation
        const nowEpochMs = yield* Clock.currentTimeMillis
        const sequence = yield* Ref.updateAndGet(
          counter,
          (current) => current + 1,
        )
        const entropy = yield* crypto.randomInt
        const draft = {
          schemaVersion: VIRTUALIZATION_BROKER_REQUEST_SCHEMA_VERSION,
          protocolVersion: APPLE_VIRTUALIZATION_BROKER_PROTOCOL_VERSION,
          requestNonce: `nonce:${bindings.place.placeId}:${String(bindings.place.generation)}:${String(sequence)}:${Math.abs(entropy).toString(16)}`,
          issuedAtEpochMs: nowEpochMs,
          expiresAtEpochMs:
            nowEpochMs + APPLE_VIRTUALIZATION_REQUEST_LIFETIME_MS,
          place: bindings.place,
          machine: bindings.machine,
          operation,
        }
        return yield* input.attestation
          .bindRequest({
            draft,
            helperObservation,
            gatewayCommitment: bindings.gatewayCommitment,
            nowEpochMs,
          })
          .pipe(
            Effect.mapError((error) =>
              lifecycleError(
                "attestation_refused",
                operation._tag,
                error.message,
              ),
            ),
          )
      })

    const clientFailed =
      (operation: AppleVirtualizationBrokerOperationKind) =>
      (error: AppleVirtualizationBrokerClientError) =>
        lifecycleError(
          "client_failed",
          operation,
          error.message,
          error.code === "transport_failed",
        )

    const submit = (operation: AppleVirtualizationBrokerOperation) =>
      input.session
        .submit(bind(operation))
        .pipe(
          Effect.catchTag("AppleVirtualizationBrokerClientError", (error) =>
            Effect.fail(clientFailed(operation._tag)(error)),
          ),
        )

    const acceptedResult = (
      operation: AppleVirtualizationBrokerOperation,
      response: AppleVirtualizationBrokerResponse,
    ): Effect.Effect<
      Extract<
        AppleVirtualizationBrokerResponse["result"],
        { _tag: "accepted" }
      >,
      AppleVirtualizationLifecycleError
    > => {
      const result = response.result
      if (result._tag === "accepted") return Effect.succeed(result)
      if (result._tag === "refused") {
        return Effect.fail(
          lifecycleError(
            refusalCode(result.code),
            operation._tag,
            result.message,
            result.retryable,
          ),
        )
      }
      return Effect.fail(
        lifecycleError("broker_failed", operation._tag, result.message),
      )
    }

    const accepted = (operation: AppleVirtualizationBrokerOperation) =>
      submit(operation).pipe(
        Effect.flatMap((response) => acceptedResult(operation, response)),
      )

    const observed = (operation: AppleVirtualizationBrokerOperation) =>
      accepted(operation).pipe(Effect.map((result) => result.observation))

    return {
      preflight: observed({ _tag: "preflight" }),
      allocate: observed(
        input.packCacheRef !== undefined
          ? { _tag: "allocate", packCacheRef: input.packCacheRef }
          : { _tag: "allocate" },
      ),
      exportPackCache: (input_) =>
        accepted({
          _tag: "export_pack_cache",
          attemptRef: input_.attemptRef,
          packCacheRef: input_.stagingRef,
        }).pipe(
          Effect.andThen(
            awaitAppleVirtualizationSeal(
              accepted({
                _tag: "seal_pack_cache",
                packCacheRef: input_.stagingRef,
                publishedRef: input_.publishedRef,
              }),
            ),
          ),
          Effect.map((sealed) => sealed.packCacheDisk),
          Effect.catchTag("AppleVirtualizationPackCacheError", (error) =>
            Effect.fail(
              lifecycleError("broker_failed", "seal_pack_cache", error.message),
            ),
          ),
        ),
      quiesce: (attemptRef) => observed({ _tag: "quiesce", attemptRef }),
      observe: observed({ _tag: "observe" }),
      sample: accepted({ _tag: "sample" }).pipe(
        Effect.flatMap((result) =>
          "resourceSample" in result
            ? Effect.succeed(result.resourceSample)
            : Effect.fail(
                lifecycleError(
                  "broker_failed",
                  "sample",
                  "Apple Virtualization sample returned no resource sample.",
                ),
              ),
        ),
      ),
      release: observed({ _tag: "release" }),
      recover: observed({ _tag: "recover" }),
    }
  })
}

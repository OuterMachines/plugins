import { readLocalComputerIdentity } from "@outer/gate/substrate"
import { FirecrackerPrivilegedBrokerError } from "@outermachines/visor/firecracker/protocol"
import { Effect, FileSystem, Option } from "effect"
import { FIRECRACKER_RUNTIME_PACK_ID } from "#firecracker/runtime-pack"

const refused = (code: string, message: string) =>
  new FirecrackerPrivilegedBrokerError({ code, message })

export const firecrackerInstallCaller = (input: {
  readonly gatewayRoot: string
  readonly packVersion: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const identity = yield* readLocalComputerIdentity({
      substrateRoot: input.gatewayRoot,
    }).pipe(
      Effect.mapError(() =>
        refused(
          "gateway_identity",
          "The Gateway's computer identity could not be read.",
        ),
      ),
    )
    if (identity === undefined)
      return yield* refused(
        "gateway_identity",
        `${input.gatewayRoot} holds no computer identity; start that Gateway once so it has one.`,
      )
    const uid = Option.getOrUndefined((yield* fs.stat(input.gatewayRoot)).uid)
    if (uid === undefined || uid === 0)
      return yield* refused(
        "gateway_uid",
        "The Gateway root must belong to the Gateway's own account, not root.",
      )
    return {
      computerId: identity.computerId,
      caller: {
        uid,
        artifactPackId: FIRECRACKER_RUNTIME_PACK_ID,
        data: {
          computerId: identity.computerId,
          runtimePackAvailability: {
            packId: FIRECRACKER_RUNTIME_PACK_ID,
            version: input.packVersion,
            mode: "managed",
            state: "available",
          },
        },
      },
    }
  })

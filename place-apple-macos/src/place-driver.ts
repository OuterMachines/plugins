import { appleVirtualizationHostBrokerServices } from "@outer/plugin-place-apple-virtualization/host-broker"
import { appleVirtualizationMacosIdentity } from "@outer/plugin-place-apple-virtualization/shared/driver"
import { makeAppleVirtualizationPlaceDriver } from "@outer/plugin-place-apple-virtualization/shared/place-driver"
import { PlaceDriver, PlaceDriverHost, placeError } from "@outer/services/place"
import { RuntimeExecutableTargetArtifacts } from "@outer/services/runtime-executable"
import { Effect, Layer, Option } from "effect"
import { makeAppleMacosLocalBuild } from "#apple-macos/template-provisioning"

export const appleMacosPlaceDriver = Layer.effect(
  PlaceDriver,
  Effect.gen(function* () {
    const driver = yield* PlaceDriver
    const host = yield* PlaceDriverHost
    const opening = host.opening
    const artifact = opening.artifact
    const made = makeAppleMacosLocalBuild(opening.dataRoot, {
      mint: (instanceKey) => host.dialIn({ instanceKey }),
      connected: (instanceId) =>
        host
          .dialInConnected({ instanceId })
          .pipe(Effect.map((answer) => answer.fence)),
      end: (instanceId, reason) =>
        host.endDialIn({ instanceId, reason }).pipe(Effect.ignore),
    })
    const localBuild = yield* artifact === undefined
      ? made
      : made.pipe(
          Effect.provideService(RuntimeExecutableTargetArtifacts, {
            describe: () => Effect.succeed(artifact.manifest),
            resolve: () => Effect.succeed(artifact),
          }),
        )
    if (Option.isNone(localBuild)) return driver
    const build = localBuild.value
    return PlaceDriver.of({
      ...driver,
      "provisioner.built": () => build.built,
      "provisioner.toolsUnavailable": () => build.toolsUnavailable,
      "provisioner.build": ({ toolPath }, call) =>
        build.run({ toolPath, progress: call.progress }).pipe(
          Effect.mapError((cause) =>
            placeError({
              code: "launch_failed",
              message: cause.message,
              cause,
            }),
          ),
        ),
      "provisioner.remove": () => build.remove.pipe(Effect.as(null)),
    })
  }),
).pipe(
  Layer.provide(
    makeAppleVirtualizationPlaceDriver(appleVirtualizationMacosIdentity),
  ),
  Layer.provide(appleVirtualizationHostBrokerServices),
)

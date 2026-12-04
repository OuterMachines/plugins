import { PlaceError, placeError } from "@outer/services/place"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import type { FirecrackerBrokerLocatorSchema } from "#firecracker/privileged-broker-protocol"
import {
  FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION,
  ManagedGuestImageManifestSchema,
} from "#firecracker/managed-guest-image"
import * as Crypto from "@outer/utils/crypto"
import * as Hex from "effect/encoding/Hex"

export const FIRECRACKER_COMPUTER_PATH = "/etc/outer-firecracker/computer.json"

export const FIRECRACKER_REINSTALL_STEPS =
  "Setting it up again installs this Outer's in its place and keeps the earlier one aside."

const MANIFEST_MAX_BYTES = 1_048_576n
const ISSUE_MAX_CHARACTERS = 512

const unusable = (problem: string, cause?: unknown) =>
  placeError({
    code: "validation_failed",
    message: `${problem} ${FIRECRACKER_REINSTALL_STEPS}`,
    cause,
  })

const InstalledSchemaVersion = Schema.fromJsonString(
  Schema.Struct({ schemaVersion: Schema.String }),
)

const imageVersion = (schemaVersion: string) => {
  const found = /\.v(\d+)$/u.exec(schemaVersion)
  return found?.[1] === undefined ? null : Number(found[1])
}

const refusedManifest = (manifestText: string, issue: string) => {
  const installed = Option.getOrNull(
    Option.map(
      Schema.decodeUnknownOption(InstalledSchemaVersion)(manifestText),
      (decoded) => decoded.schemaVersion,
    ),
  )
  const installedVersion = installed === null ? null : imageVersion(installed)
  const currentVersion = imageVersion(
    FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION,
  )
  if (
    installed !== null &&
    installedVersion !== null &&
    currentVersion !== null &&
    installedVersion !== currentVersion
  )
    return unusable(
      `The Firecracker install on this computer is ${installedVersion < currentVersion ? "older" : "newer"} than this Outer: its VM image is ${installed} and this Outer reads ${FIRECRACKER_MANAGED_GUEST_IMAGE_SCHEMA_VERSION}, so its VMs cannot start.`,
    )
  return unusable(
    `The Firecracker install on this computer has a VM image this Outer cannot use (${issue.slice(0, ISSUE_MAX_CHARACTERS)}), so its VMs cannot start.`,
  )
}

export const readFirecrackerInstalledImage = (
  locator: Pick<
    Schema.Schema.Type<typeof FirecrackerBrokerLocatorSchema>,
    "releaseRoot" | "imageManifestSha256"
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const crypto = yield* Crypto.Crypto
    const manifestPath = path.join(
      locator.releaseRoot,
      "image",
      "manifest.json",
    )
    if ((yield* fs.realPath(manifestPath)) !== manifestPath)
      return yield* Effect.fail(
        unusable(
          "The Firecracker install on this computer has an image manifest that is not canonical.",
        ),
      )
    const manifestInfo = yield* fs.stat(manifestPath)
    if (manifestInfo.type !== "File" || manifestInfo.size > MANIFEST_MAX_BYTES)
      return yield* Effect.fail(
        unusable(
          "The Firecracker install on this computer has an image manifest that exceeds its file boundary.",
        ),
      )
    for (
      let current = manifestPath;
      current !== path.dirname(current);
      current = path.dirname(current)
    ) {
      const info = yield* fs.stat(current)
      if (Option.getOrNull(info.uid) !== 0 || (info.mode & 0o022) !== 0)
        return yield* Effect.fail(
          unusable(
            `The Firecracker install on this computer is not held in root-owned immutable paths: ${current} is not.`,
          ),
        )
    }
    const manifestText = yield* fs.readFileString(manifestPath)
    const digest = yield* crypto.digest(
      "SHA-256",
      new TextEncoder().encode(manifestText),
    )
    if (`sha256:${Hex.encode(digest)}` !== locator.imageManifestSha256)
      return yield* Effect.fail(
        unusable(
          "The Firecracker install on this computer has an image manifest that differs from its admitted locator.",
        ),
      )
    return yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ManagedGuestImageManifestSchema),
      { onExcessProperty: "error" },
    )(manifestText).pipe(
      Effect.mapError((error) => refusedManifest(manifestText, error.message)),
    )
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof PlaceError
        ? cause
        : unusable(
            `The Firecracker install on this computer has no VM image this Outer can read: ${cause.message.slice(0, ISSUE_MAX_CHARACTERS)}.`,
            cause,
          ),
    ),
  )

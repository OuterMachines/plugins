import { environmentDigestOf } from "@outer/services/place"

export function applePlaceDigest(input: {
  readonly templateSealFingerprint: string
  readonly helperArtifactDigest: string
  readonly execServerDigest: string
  readonly setupDigest: string | null
  readonly guestPackCopyDigests?: ReadonlyArray<string>
}) {
  const copies = [...new Set(input.guestPackCopyDigests ?? [])].sort()
  const parts = {
    template: input.templateSealFingerprint,
    helper: input.helperArtifactDigest,
    execServer: input.execServerDigest,
    setup: input.setupDigest,
  }
  return copies.length === 0
    ? environmentDigestOf(parts)
    : environmentDigestOf({ ...parts, guestPackCopies: copies.join(",") })
}

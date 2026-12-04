import type { Path } from "effect"

const FIRECRACKER_OUTER_DRIVE_DIRECTORY = "outer-drives"

export const firecrackerOuterDriveRoot = (
  path: Path.Path,
  jailRootBase: string,
) => path.join(path.dirname(jailRootBase), FIRECRACKER_OUTER_DRIVE_DIRECTORY)

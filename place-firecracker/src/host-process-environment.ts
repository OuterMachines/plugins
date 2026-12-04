import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"

export const firecrackerHostProcessEnvironment =
  makeRuntimeExecutableEnvironmentProjection({
    projectionClass: "confinement_provider_host",
    managedPlatform: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
  })

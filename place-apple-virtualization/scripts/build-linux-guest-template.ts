#!/usr/bin/env bun
import {
  APPLE_LINUX_GUEST_DHCP_EVENT_SCRIPT,
  APPLE_LINUX_GUEST_INIT_SCRIPT,
  APPLE_LINUX_TEMPLATE_BUILD_SCRIPT,
  extractAppleLinuxKernelImage,
  makeAppleLinuxTemplateDraft,
  verifyAppleLinuxTemplateBuildInputs,
  appleLinuxTemplateBaseFingerprint,
} from "#apple-virtualization/linux-template-build"
import {
  makeProjectedCommand,
  spawnProjectedCommand,
} from "@outer/process-environment/process"
import { makeRuntimeExecutableEnvironmentProjection } from "@outer/process-environment"
import { Effect, Layer } from "effect"
import { FileSystem } from "effect/FileSystem"
import { Path } from "effect/Path"
import {
  AppleVirtualizationTemplateService,
  appleVirtualizationTemplateLive,
  describeTemplateArtifact,
} from "#apple-virtualization/template"
import { digestJson } from "#apple-virtualization/digest"
import { APPLE_LINUX_BUILD_IMAGE } from "#apple-virtualization/linux-template-build-inputs"
import * as BunServices from "@outer/utils/bun-services"

const CONTAINER_INPUTS_FLAG = "--container-inputs"

const containerArguments = (input: {
  readonly stagingRoot: string
  readonly templateRoot: string
  readonly inputsRoot: string
  readonly image: string
}) => [
  "run",
  "--rm",
  "--platform",
  "linux/arm64",
  "-v",
  `${input.stagingRoot}:/staging:ro`,
  "-v",
  `${input.templateRoot}:/out`,
  "--network",
  "none",
  "-v",
  `${input.inputsRoot}:/inputs:ro`,
  input.image,
  "sh",
  "/staging/build.sh",
]

const containerInputsDigest = () =>
  digestJson({
    arguments: containerArguments({
      stagingRoot: "/staging-root",
      templateRoot: "/template-root",
      inputsRoot: "/inputs-root",
      image: APPLE_LINUX_BUILD_IMAGE,
    }),
    init: APPLE_LINUX_GUEST_INIT_SCRIPT,
    dhcpEvent: APPLE_LINUX_GUEST_DHCP_EVENT_SCRIPT,
    build: APPLE_LINUX_TEMPLATE_BUILD_SCRIPT,
  })

function usage(): never {
  process.stderr.write(
    "usage: bun scripts/build-linux-guest-template.ts --template-root <output directory> --inputs-root <locked Ubuntu build input directory> | --container-inputs\n",
  )
  process.exit(64)
}

function parseArguments(argv: ReadonlyArray<string>) {
  let inputsRoot: string | null = null
  let templateRoot: string | null = null
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (value === undefined) usage()
    if (flag === "--template-root") templateRoot = value
    else if (flag === "--inputs-root") inputsRoot = value
    else usage()
  }
  if (templateRoot === null || inputsRoot === null) usage()
  return { templateRoot, inputsRoot }
}

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem
  const path = yield* Path
  const templates = yield* AppleVirtualizationTemplateService
  const arguments_ = parseArguments(process.argv.slice(2))
  const templateRoot = path.resolve(arguments_.templateRoot)
  const inputsRoot = path.resolve(arguments_.inputsRoot)
  const buildInputs = yield* verifyAppleLinuxTemplateBuildInputs(inputsRoot)
  yield* fileSystem.makeDirectory(templateRoot, { recursive: true })
  const stagingRoot = path.join(templateRoot, ".staging")
  yield* fileSystem.makeDirectory(stagingRoot, { recursive: true })
  yield* fileSystem.writeFileString(
    path.join(stagingRoot, "init"),
    APPLE_LINUX_GUEST_INIT_SCRIPT,
  )
  yield* fileSystem.writeFileString(
    path.join(stagingRoot, "dhcp-event"),
    APPLE_LINUX_GUEST_DHCP_EVENT_SCRIPT,
  )
  yield* fileSystem.writeFileString(
    path.join(stagingRoot, "build.sh"),
    APPLE_LINUX_TEMPLATE_BUILD_SCRIPT,
  )
  const environmentProjection =
    yield* makeRuntimeExecutableEnvironmentProjection({
      projectionClass: "confinement_provider_host",
      launchDeclaration: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
      },
    })
  const exitCode = yield* Effect.scoped(
    Effect.flatMap(
      spawnProjectedCommand(
        makeProjectedCommand(
          "docker",
          containerArguments({
            stagingRoot,
            templateRoot,
            inputsRoot,
            image: buildInputs.image,
          }),
          {
            detached: false,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
            environmentProjection,
          },
        ),
      ),
      (handle) => handle.exitCode,
    ),
  )
  if (Number(exitCode) !== 0) {
    yield* Effect.fail(
      new Error(`docker build exited with ${String(exitCode)}`),
    )
  }
  const packagedKernelPath = path.join(templateRoot, "vmlinuz.packaged")
  yield* fileSystem.writeFile(
    path.join(templateRoot, "vmlinuz"),
    yield* extractAppleLinuxKernelImage(
      yield* fileSystem.readFile(packagedKernelPath),
    ),
  )
  yield* fileSystem.remove(packagedKernelPath)
  yield* fileSystem.remove(path.join(templateRoot, "initramfs"), {
    force: true,
  })
  const kernel = yield* describeTemplateArtifact({
    templateRoot,
    fileName: "vmlinuz",
  })
  const sealed = yield* templates.seal({
    templateRoot,
    draft: makeAppleLinuxTemplateDraft({
      baseDisk: yield* describeTemplateArtifact({
        templateRoot,
        fileName: "base.img",
      }),
      kernel,
      baseFingerprint: yield* appleLinuxTemplateBaseFingerprint({
        buildInputs,
        kernelDigest: kernel.digest,
      }),
    }),
  })
  yield* fileSystem.remove(stagingRoot, { recursive: true })
  process.stdout.write(
    `${JSON.stringify({ templateRoot, templateId: sealed.manifest.templateId, sealFingerprint: sealed.manifest.sealFingerprint })}\n`,
  )
})

const layer = BunServices.layer

const requested =
  process.argv.length === 3 && process.argv[2] === CONTAINER_INPUTS_FLAG
    ? containerInputsDigest().pipe(
        Effect.map((containerInputs) => {
          process.stdout.write(`${JSON.stringify({ containerInputs })}\n`)
        }),
      )
    : program

Effect.runPromise(
  requested.pipe(
    Effect.provide(
      appleVirtualizationTemplateLive.pipe(Layer.provideMerge(layer)),
    ),
    Effect.tapError((error) =>
      Effect.sync(() => {
        process.stderr.write(`${String(error)}\n`)
      }),
    ),
  ),
).catch((error: Error) => {
  process.stderr.write(`${String(error)}\n`)
  process.exit(1)
})

import { definePlugin } from "@outer/authoring/plugin"
import {
  RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
  validateRuntimePackProvision,
} from "@outer/services/runtime-executable"
import { Effect } from "effect"
import { gitFolderProvider } from "#outer-plugin-git/folder-provider"

export * from "#outer-plugin-git/folder-provider"

export const gitRuntimePackChildEnvironment = {
  names: [
    "GIT_AUTHOR_DATE",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_DATE",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
  ],
  fixed: {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  },
} as const

export const gitRuntimePackProvision = Effect.runSync(
  validateRuntimePackProvision({
    schemaVersion: RUNTIME_PACK_PROVISION_SCHEMA_VERSION,
    packId: "outer.git",
    version: "2.39.0",
    provider: { providerId: "git" },
    managedTargets: [],
    ambientWitnesses: [
      {
        witnessId: "outer.git.owner-local",
        versionPolicy: "minimum",
        discovery: [{ kind: "executable-name", value: "git" }],
        versionCommand: {
          executableName: "git",
          args: ["--version"],
          outputPattern:
            "^git version (?<version>[0-9]+\\.[0-9]+\\.[0-9]+)(?: .*)?$",
        },
        requiredEntrypoints: ["git"],
        provenanceClasses: [
          "operating-system",
          "package-manager",
          "operator-managed",
        ],
        requiredEnvironment: [],
        closureRequirements: [
          {
            closureId: "outer.git.entrypoint",
            kind: "file",
            source: { kind: "entrypoint", entrypointName: "git" },
            maximumFiles: 1,
            maximumBytes: 1_000_000_000,
          },
          {
            closureId: "outer.git.exec-path",
            kind: "tree",
            source: {
              kind: "command-output",
              entrypointName: "git",
              args: ["--exec-path"],
              outputPattern: "^(?<path>.+)$",
            },
            maximumFiles: 10_000,
            maximumBytes: 1_000_000_000,
          },
          {
            closureId: "outer.git.templates",
            kind: "tree",
            source: {
              kind: "command-output",
              entrypointName: "git",
              args: ["--exec-path"],
              outputPattern: "^(?<path>.+)$",
              pathProjection: {
                parentLevels: 2,
                relativePath: "share/git-core/templates",
              },
            },
            maximumFiles: 1_024,
            maximumBytes: 16_777_216,
          },
        ],
      },
    ],
    manualRemediation: {
      responsibleParty: "user",
      summary:
        "Install a compatible Git distribution on the selected computer.",
      instructions:
        "Install Git 2.39.0 or newer through the operating system or an approved package manager, then recheck Runtime Pack convergence.",
      documentationUrl: "https://git-scm.com/downloads",
    },
    dependencies: [],
    revoked: false,
  }),
)

export default definePlugin({
  id: "git",
  name: "Git",
  displayName: "Git",
  description:
    "Git repository Folder provider with mirror custody and fetch-only serving.",
  tags: ["git", "repositories", "version-control", "folders"],
  image: "./assets/git.svg",
  enabledByDefault: true,
  runtimePacks: [
    {
      packId: "outer.git",
      versionRange: "^2.39.0",
      entrypoint: "git",
      environment: gitRuntimePackChildEnvironment,
    },
  ],
  runtimePackProvisions: [gitRuntimePackProvision],
  providers: [gitFolderProvider],
  accounts: {
    kinds: [
      {
        id: "git-commits",
        label: "Name and email for commits",
        description:
          "The name and email the commits your Tasks make in Git and Jujutsu Folders are made under, when no account for the Folder's remote site, such as GitHub, applies. Choose one for each Space, so a work Space and a personal one can commit as different people.",
        type: "token",
        family: "commit-identity",
        familyName: "Name and email for commits",
        commitIdentity: true,
        instructions:
          "Your own are what `git config user.name` and `git config user.email` print.",
        site: "commits.invalid",
        fields: [
          { key: "name", label: "Name", placeholder: "Your Name" },
          { key: "email", label: "Email", placeholder: "you@example.com" },
        ],
      },
    ],
  },
})

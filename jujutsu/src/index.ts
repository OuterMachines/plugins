import { definePlugin } from "@outer/authoring/plugin"
import { jujutsuRuntimePackProvision } from "#outer-plugin-jujutsu/runtime-pack-provision"
import { jujutsuFolderProvider } from "#outer-plugin-jujutsu/folder-provider"
import { jujutsuVmSetup } from "#outer-plugin-jujutsu/vm-setup"

export * from "#outer-plugin-jujutsu/folder-provider"

export const jujutsuRuntimePackChildEnvironment = {
  names: [
    "GIT_AUTHOR_DATE",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_DATE",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_INDEX_FILE",
  ],
  fixed: {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  },
} as const

export default definePlugin({
  id: "jujutsu",
  name: "Jujutsu",
  displayName: "Jujutsu",
  description: "Jujutsu repository Folder provider.",
  tags: ["jj", "repositories", "version-control", "folders"],
  image: "./assets/jujutsu.svg",
  enabledByDefault: true,
  runtimePacks: [
    {
      packId: "outer.git",
      versionRange: "^2.39.0",
      entrypoint: "git",
      environment: jujutsuRuntimePackChildEnvironment,
    },
    {
      packId: "outer.jujutsu",
      versionRange: "^0.33.0",
      entrypoint: "jj",
      environment: jujutsuRuntimePackChildEnvironment,
    },
  ],
  runtimePackProvisions: [jujutsuRuntimePackProvision],
  vmSetup: jujutsuVmSetup,
  providers: [jujutsuFolderProvider],
  accounts: {
    kinds: [
      {
        id: "jujutsu-commits",
        label: "Name and email for commits",
        description:
          "The name and email the commits your Tasks make in Jujutsu and Git Folders are made under, when no account for the Folder's remote site, such as GitHub, applies. Choose one for each Space, so a work Space and a personal one can commit as different people.",
        type: "token",
        family: "commit-identity",
        familyName: "Name and email for commits",
        commitIdentity: true,
        instructions:
          "Your own are what `jj config get user.name` and `jj config get user.email` print.",
        site: "commits.invalid",
        fields: [
          { key: "name", label: "Name", placeholder: "Your Name" },
          { key: "email", label: "Email", placeholder: "you@example.com" },
        ],
      },
    ],
  },
})

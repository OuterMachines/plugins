import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"
import type { PluginUserServiceRuntimeContext } from "@outer/authoring"
import { PasswordSourceProtocol } from "@outer/services/protocols"
import { RuntimePasswordSourceService } from "@outer/services/password-source"
import { Layer } from "effect"
import {
  onePasswordList,
  onePasswordOpen,
  onePasswordSave,
  onePasswordStatus,
} from "#onepassword/op"
import {
  configuredVaults,
  OnePasswordSettingsSchema,
  onePasswordSettings,
  onePasswordSettingsForm,
} from "#onepassword/settings"

export const ONEPASSWORD_PLUGIN_ID = "onepassword"
export const ONEPASSWORD_SOURCE_ID = "onepassword-cli"

type OnePasswordRuntime = PluginUserServiceRuntimeContext

const resolvedSettings = (runtime: OnePasswordRuntime) =>
  onePasswordSettings(runtime.userSettings ?? runtime.serviceSettings ?? {})

export const onePasswordProvider = Provider.make({
  id: ONEPASSWORD_SOURCE_ID,
  displayName: "1Password",
  description:
    "Supplies logins, tokens and AWS SigV4 credentials from selected 1Password vaults into Outer's password broker through the 1Password CLI (op).",
  enabledByDefault: true,
  protocol: PasswordSourceProtocol.ref,
  capabilities: [
    {
      type: "password_source",
      passwordSourceId: ONEPASSWORD_SOURCE_ID,
      serviceId: ONEPASSWORD_SOURCE_ID,
      displayName: "1Password",
      description:
        "Reads and saves credentials in configured 1Password vaults through the local 1Password CLI (op).",
      writable: true,
      protocol: PasswordSourceProtocol.ref,
    },
  ],
  resolveState(runtime: OnePasswordRuntime) {
    const settings = resolvedSettings(runtime)
    const vaults = configuredVaults(settings)
    if (vaults.length === 0)
      return {
        available: false,
        reason:
          "Configure at least one 1Password vault in this Space's 1Password settings.",
      }
    return { available: true }
  },
  createRuntimeLayer(runtime: OnePasswordRuntime) {
    const settings = resolvedSettings(runtime)
    return Layer.succeed(
      RuntimePasswordSourceService,
      RuntimePasswordSourceService.of({
        status: () => onePasswordStatus(settings),
        list: async () => ({ entries: await onePasswordList(settings) }),
        open: (input) => onePasswordOpen(settings, input),
        save: (input) => onePasswordSave(settings, input),
      }),
    )
  },
})

export default definePlugin({
  id: ONEPASSWORD_PLUGIN_ID,
  name: "1Password",
  displayName: "1Password",
  description:
    "Connect selected 1Password vaults to Outer's password broker via the 1Password CLI (op). Agents use or fill items through Outer without ever seeing secret values.",
  tags: ["passwords", "credentials", "1password"],
  image: "./assets/icon.svg",
  enabledByDefault: false,
  settings: {
    user: {
      schema: OnePasswordSettingsSchema,
      form: onePasswordSettingsForm,
    },
  },
  providers: [onePasswordProvider],
})

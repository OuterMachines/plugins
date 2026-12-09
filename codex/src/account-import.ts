import type { ProcessorSetupAccountImport } from "@outer/gate/contracts/processor-setup"

export const codexCredentialFileFormat = {
  id: "codex.auth-json",
  version: "1",
  entries: [
    {
      providerId: "openai",
      credentialType: "api_key",
      key: ["OPENAI_API_KEY"],
    },
    {
      providerId: "openai-codex",
      credentialType: "oauth",
      access: ["tokens", "access_token"],
      refresh: ["tokens", "refresh_token"],
      accountId: ["tokens", "account_id"],
      expires: { kind: "jwt_expiry", path: ["tokens", "access_token"] },
    },
  ],
} as const satisfies ProcessorSetupAccountImport["format"]

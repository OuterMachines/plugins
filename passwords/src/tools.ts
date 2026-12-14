import { SecretNameSchema } from "@outer/gate/contracts/account-settings"
import {
  PasswordApprovalFields,
  PasswordFieldNamesSchema,
  PasswordHolderSchema,
  PasswordKindSchema,
  PasswordScopeFields,
  PasswordSiteSchema,
  PasswordSourceIdSchema,
  PasswordUsernameSchema,
} from "@outer/gate/contracts/passwords"
import { Schema } from "effect"

export const PASSWORDS_SERVER_ID = "passwords"

const EnvironmentNameSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
).annotate({
  description: "The environment variable the command reads the secret from.",
})

const PlaceSchema = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "Place ID from tools.places.list({}). Defaults to the Place selected for this Attempt.",
  }),
)

export const ListArgumentsSchema = Schema.Struct({})

const TypingCallSchema = Schema.Struct({
  server: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "The typing tool's server, such as cua-driver or browser, when tool is the tool's own name.",
    }),
  ),
  tool: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "The typing tool as you call it, such as mcp_cua-driver_browser_type, mcp_browser_browser_type or a browser place's type or fill.",
  }),
  arguments: Schema.Record(Schema.String, Schema.Json).annotate({
    description:
      "The typing tool's own arguments, with a stand-in such as {{password}}, {{username}}, {{one_time_code}} or {{pin}} where each saved value goes.",
  }),
})

export const FillArgumentsSchema = Schema.Struct({
  site: PasswordSiteSchema,
  username: Schema.optionalKey(PasswordUsernameSchema),
  place: PlaceSchema,
  calls: Schema.Array(TypingCallSchema)
    .check(Schema.isMinLength(1), Schema.isMaxLength(8))
    .annotate({
      description:
        "The typing calls to make in order, each one tool call with stand-ins where the values go.",
    }),
})

export const UseArgumentsSchema = Schema.Struct({
  site: PasswordSiteSchema,
  username: Schema.optionalKey(PasswordUsernameSchema),
  environment_variable: Schema.optionalKey(EnvironmentNameSchema),
  command: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "One shell command. It passes the same command rules as your own shell, then runs once in this Task's folder there with the secret in its environment variable (or AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and optional AWS_SESSION_TOKEN for an aws_sigv4 credential); its output comes back with the secret removed.",
  }),
  place: PlaceSchema,
})

const AskedFieldsSchema = Schema.optionalKey(PasswordFieldNamesSchema).annotate(
  {
    description:
      "The secret fields the login keeps beside its password that the person types in, such as pin or security_answer, and one_time_code for the setup secret of its one-time codes (the key a site shows for an authenticator app). You never see them.",
  },
)

export const SaveArgumentsSchema = Schema.Struct({
  site: PasswordSiteSchema,
  username: PasswordUsernameSchema,
  holder: Schema.optionalKey(PasswordHolderSchema),
  sourceId: Schema.optionalKey(PasswordSourceIdSchema),
  ...PasswordScopeFields,
  ...PasswordApprovalFields,
  fields: AskedFieldsSchema,
})

export const RequestArgumentsSchema = Schema.Struct({
  site: PasswordSiteSchema,
  username: Schema.optionalKey(PasswordUsernameSchema),
  kind: PasswordKindSchema,
  holder: Schema.optionalKey(PasswordHolderSchema),
  sourceId: Schema.optionalKey(PasswordSourceIdSchema),
  ...PasswordScopeFields,
  ...PasswordApprovalFields,
  fields: AskedFieldsSchema,
  name: Schema.optionalKey(SecretNameSchema).annotate({
    description:
      "For a token that settings refer to by name, such as an MCP server's auth secret: the name it is saved under. Its username is its name.",
  }),
})

const inputSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema).schema
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    document.type === "object"
      ? document
      : { type: "object", properties: {}, additionalProperties: false },
  )
}

export const passwordTools = [
  {
    name: "list_passwords",
    description:
      "List the saved passwords this Task can use: each site, username and the names of the fields it keeps, or a named token's site and name, never a value. Pass a named token's name as the username to use_password.",
    inputSchema: inputSchema(ListArgumentsSchema),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "fill_login",
    description:
      "Type a saved login with any typing tool, such as a browser's type tool or computer use's browser_type, without ever seeing its values. Name each typing call, its tool and its own arguments, with a stand-in where each value goes: {{username}}, {{password}}, {{one_time_code}} (typed as its current code) or another field list_passwords names, such as {{pin}}. Outer puts the values in only as it sends each call, and its answer comes back with them removed. When the tool can say which page it types into, Outer checks the page is on the login's own site first, and that a password goes only into a password field; otherwise the person is asked first. Read the page with the same tool first, so you know its elements.",
    inputSchema: inputSchema(FillArgumentsSchema),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "use_password",
    description:
      "Run one command with a saved token, key or AWS SigV4 credential in its environment, in this Task's folder in the Place you name or the one selected for this Attempt. The command passes the same command rules as your own shell there. The secret never enters your context: the command's output comes back with it removed, including its Basic-auth and URL or form encodings. For a login or token, name environment_variable. For an aws_sigv4 credential, leave environment_variable out: Outer sets AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN when saved). In a place that does not run as the password's owner, such as a VM or the sandbox, the environment holds placeholders instead, which Outer's outbound connection swaps into request headers (or re-signs AWS4-HMAC-SHA256 requests) to that site only, on the paths and methods it was saved for; a request that carries a placeholder to another host is refused.",
    inputSchema: inputSchema(UseArgumentsSchema),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "save_password",
    description:
      "Make a new strong password for a site's login and save it, for example before filling a sign-up form. You never see it; fill_login types it. Name fields to have the person type the login's other secrets, such as its one_time_code setup once the site shows it; this Task then waits for the answer. A token or key you need from the person comes through request_password instead.",
    inputSchema: inputSchema(SaveArgumentsSchema),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "request_password",
    description:
      "Ask the person to type a password this Task needs, and any fields the login keeps beside it. They go straight into the vault; you only learn that they were saved, and this Task waits for the answer. Give paths and methods to limit where on its site the password may be sent. When you need a password, token or key the vault does not hold, call this at once: never ask the person to paste it into the conversation or set it in an environment variable, and never explain how to provide it instead.",
    inputSchema: inputSchema(RequestArgumentsSchema),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const

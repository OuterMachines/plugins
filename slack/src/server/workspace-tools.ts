import fs from "node:fs"
import path from "node:path"
import type { OuterToolDefinition, OuterToolHandler } from "@outer/sdk"
import { Effect, Predicate, Schema } from "effect"
import { markdownToSlackMrkdwn } from "#slack/format"
import type { SlackWebApi } from "#slack/server/web-api"

const OkSchema = Schema.Struct({ ok: Schema.Literal(true) })
const UploadUrlSchema = Schema.Struct({
  upload_url: Schema.String,
  file_id: Schema.String,
})
const CanvasSchema = Schema.Struct({ canvas_id: Schema.String })
const ChannelSchema = Schema.Struct({
  channel: Schema.Struct({
    id: Schema.String,
    name: Schema.optional(Schema.String),
  }),
})
type SlackTool = {
  readonly definition: OuterToolDefinition
  readonly handler: OuterToolHandler
}

function result(text: string, structuredContent: Schema.Json) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  }
}

function tool<S extends Schema.Decoder<unknown>>(input: {
  readonly name: string
  readonly description: string
  readonly effects: "read_only" | "mutating"
  readonly destructive?: boolean
  readonly properties: Record<string, Schema.Json>
  readonly required: ReadonlyArray<string>
  readonly args: S
  readonly run: (
    args: S["Type"],
  ) => Effect.Effect<ReturnType<typeof result>, Error>
}): SlackTool {
  return {
    definition: {
      name: input.name,
      description: input.description,
      effects: input.effects,
      annotations: {
        readOnlyHint: input.effects === "read_only",
        destructiveHint: input.destructive === true,
      },
      inputSchema: {
        type: "object",
        properties: input.properties,
        required: [...input.required],
        additionalProperties: false,
      },
    },
    handler: async (args) =>
      await Effect.runPromise(
        Schema.decodeUnknownEffect(input.args)(args).pipe(
          Effect.mapError(
            (cause) =>
              new Error(`${input.name} was called with ${cause.message}`),
          ),
          Effect.flatMap(input.run),
        ),
      ),
  }
}

export function slackToolProvider(tools: ReadonlyArray<SlackTool>) {
  return {
    tools: tools.map((entry) => entry.definition),
    handlers: Object.fromEntries(
      tools.map((entry) => [entry.definition.name, entry.handler]),
    ),
  }
}

const text = { type: "string" }
const channelId = {
  type: "string",
  description: "The Slack channel id, such as C0123456789.",
}
const threadTs = {
  type: "string",
  description: "The ts of the thread's first message, to act in that thread.",
}
const markdown = {
  type: "string",
  description: "Markdown content.",
}

const Channel = Schema.Trim.check(Schema.isMinLength(1))
const OptionalText = Schema.optional(Schema.String)
export function uploadSlackFile(input: {
  readonly api: SlackWebApi
  readonly token: string
  readonly filePath: string
  readonly fileName?: string
  readonly channelId?: string
  readonly threadTs?: string
  readonly comment?: string
}) {
  return Effect.gen(function* () {
    const bytes = yield* Effect.try({
      try: () => new Uint8Array(fs.readFileSync(input.filePath)),
      catch: (cause) =>
        new Error(
          `Slack file ${input.filePath} cannot be read: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
        ),
    })
    const fileName = input.fileName || path.basename(input.filePath)
    const target = yield* input.api.call(
      "files.getUploadURLExternal",
      { filename: fileName, length: bytes.length },
      UploadUrlSchema,
      input.token,
    )
    yield* input.api.upload({ url: target.upload_url, bytes })
    yield* input.api.call(
      "files.completeUploadExternal",
      {
        files: [{ id: target.file_id, title: fileName }],
        channel_id: input.channelId,
        thread_ts: input.threadTs,
        initial_comment: input.comment
          ? markdownToSlackMrkdwn(input.comment)
          : undefined,
      },
      OkSchema,
      input.token,
    )
    return target.file_id
  })
}

function canvasTools(input: {
  readonly api: SlackWebApi
  readonly token: string
  readonly who: string
}): ReadonlyArray<SlackTool> {
  const { api, token, who } = input
  return [
    tool({
      name: "create_canvas",
      description: `Create a Slack canvas ${who}, standalone or as a channel's canvas when a channel is given.`,
      effects: "mutating",
      properties: { title: text, markdown, channel: channelId },
      required: ["markdown"],
      args: Schema.Struct({
        title: OptionalText,
        markdown: Schema.String,
        channel: Schema.optional(Channel),
      }),
      run: (args) =>
        Effect.gen(function* () {
          const content = { type: "markdown", markdown: args.markdown }
          const created = args.channel
            ? yield* api.call(
                "conversations.canvases.create",
                {
                  channel_id: args.channel,
                  title: args.title,
                  document_content: content,
                },
                CanvasSchema,
                token,
              )
            : yield* api.call(
                "canvases.create",
                { title: args.title, document_content: content },
                CanvasSchema,
                token,
              )
          return result(`Created canvas ${created.canvas_id}`, {
            canvasId: created.canvas_id,
          })
        }),
    }),
    tool({
      name: "edit_canvas",
      description: `Change a Slack canvas ${who}: add markdown at its start or end, or replace all of it.`,
      effects: "mutating",
      properties: {
        canvasId: text,
        markdown,
        operation: {
          type: "string",
          enum: ["insert_at_end", "insert_at_start", "replace"],
        },
      },
      required: ["canvasId", "markdown"],
      args: Schema.Struct({
        canvasId: Channel,
        markdown: Schema.String,
        operation: Schema.optional(
          Schema.Literals(["insert_at_end", "insert_at_start", "replace"]),
        ),
      }),
      run: (args) =>
        api
          .call(
            "canvases.edit",
            {
              canvas_id: args.canvasId,
              changes: [
                {
                  operation: args.operation ?? "insert_at_end",
                  document_content: {
                    type: "markdown",
                    markdown: args.markdown,
                  },
                },
              ],
            },
            OkSchema,
            token,
          )
          .pipe(
            Effect.as(
              result(`Edited canvas ${args.canvasId}`, {
                canvasId: args.canvasId,
              }),
            ),
          ),
    }),
    tool({
      name: "delete_canvas",
      description: `Delete a Slack canvas ${who}.`,
      effects: "mutating",
      destructive: true,
      properties: { canvasId: text },
      required: ["canvasId"],
      args: Schema.Struct({ canvasId: Channel }),
      run: (args) =>
        api
          .call(
            "canvases.delete",
            { canvas_id: args.canvasId },
            OkSchema,
            token,
          )
          .pipe(
            Effect.as(
              result(`Deleted canvas ${args.canvasId}`, {
                canvasId: args.canvasId,
              }),
            ),
          ),
    }),
  ]
}

export function slackBotWorkspaceTools(input: {
  readonly api: SlackWebApi
  readonly botToken: string
}): ReadonlyArray<SlackTool> {
  const { api, botToken } = input
  return [
    tool({
      name: "delete_message",
      description: "Delete a message the app sent in Slack.",
      effects: "mutating",
      destructive: true,
      properties: { channel: channelId, ts: text },
      required: ["channel", "ts"],
      args: Schema.Struct({ channel: Channel, ts: Channel }),
      run: (args) =>
        api
          .call("chat.delete", { channel: args.channel, ts: args.ts }, OkSchema)
          .pipe(
            Effect.as(
              result(`Deleted Slack message ${args.ts}`, { ts: args.ts }),
            ),
          ),
    }),
    tool({
      name: "upload_file",
      description:
        "Upload a file from this computer to a Slack channel or thread as the app.",
      effects: "mutating",
      properties: {
        channel: channelId,
        threadTs,
        path: { type: "string", description: "The file's path." },
        fileName: text,
        comment: markdown,
      },
      required: ["channel", "path"],
      args: Schema.Struct({
        channel: Channel,
        threadTs: OptionalText,
        path: Channel,
        fileName: OptionalText,
        comment: OptionalText,
      }),
      run: (args) =>
        uploadSlackFile({
          api,
          token: botToken,
          filePath: args.path,
          fileName: args.fileName,
          channelId: args.channel,
          threadTs: args.threadTs,
          comment: args.comment,
        }).pipe(
          Effect.map((fileId) =>
            result(`Uploaded Slack file ${fileId}`, { fileId }),
          ),
        ),
    }),
    tool({
      name: "join_channel",
      description: "Have the app join a public Slack channel.",
      effects: "mutating",
      properties: { channel: channelId },
      required: ["channel"],
      args: Schema.Struct({ channel: Channel }),
      run: (args) =>
        api
          .call("conversations.join", { channel: args.channel }, ChannelSchema)
          .pipe(
            Effect.map((joined) =>
              result(`Joined Slack channel ${joined.channel.id}`, {
                channel: joined.channel.id,
              }),
            ),
          ),
    }),
    ...canvasTools({ api, token: botToken, who: "as the app" }),
  ]
}

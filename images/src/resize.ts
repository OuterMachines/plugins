import {
  type ManagedMcpToolDescriptor,
  ProgramJobInputFileSchema,
  ProgramJobOutputFileSchema,
} from "@outer/gate/contracts/space-resources"
import { Effect, FileSystem, Schema } from "effect"

const dimension = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 4096 }),
)
const size = { width: dimension, height: dimension }
const ResizeImageSchema = Schema.Struct({
  ...size,
  source: ProgramJobInputFileSchema,
  output: ProgramJobOutputFileSchema,
})
const ConfinedResizeSchema = Schema.Struct({
  ...size,
  source: Schema.Literal("source"),
  output: Schema.Literal("preview.png"),
})
const ResizedImageSchema = Schema.Struct({
  ...size,
  bytes: Schema.Int,
  mimeType: Schema.Literal("image/png"),
})

const jsonSchema = <A, I>(schema: Schema.Codec<A, I>) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

export const resizeImageDescriptor: ManagedMcpToolDescriptor = {
  name: "resize_image",
  description:
    "Resize a committed PNG, JPEG or WebP to an exact width and height in pixels, stretching to fit. Give source and output as authorized Folder aliases and relative paths. An eligible computer processes the image offline. The PNG is staged for a separate Versioned merge or Volume publish. Use the job receipt to inspect the staged file.",
  inputSchema: jsonSchema(ResizeImageSchema),
  outputSchema: jsonSchema(ResizedImageSchema),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  execution: {
    mode: "distributed",
    residency: "fleet",
    network: "locked",
    effects: "staged",
    retry: "idempotent",
    files: {
      source: { direction: "input", key: "source" },
      output: { direction: "output", key: "preview.png" },
    },
  },
}

const invalid = () =>
  new Error(
    "Choose a PNG, JPEG or WebP of at most 32 MiB and 32 million pixels, and dimensions from 1 to 4096.",
  )
export function resizeImage(callId: string, args: Schema.JsonObject) {
  return Effect.gen(function* () {
    if (process.env.OUTER_DECLARED_TOOL !== callId)
      return yield* Effect.fail(
        new Error("Resize requires a private tool job."),
      )
    const { source, output, width, height } = yield* Schema.decodeUnknownEffect(
      ConfinedResizeSchema,
      { onExcessProperty: "error" },
    )(args).pipe(Effect.mapError(invalid))
    const fs = yield* FileSystem.FileSystem
    const stat = yield* fs.lstat(source)
    if (stat.type !== "File" || stat.size > 32n * 1024n * 1024n)
      return yield* Effect.fail(invalid())
    const bytes = yield* fs.readFile(source)
    const data = yield* Effect.tryPromise({
      try: async () => {
        const image = new Bun.Image(bytes.slice(), { maxPixels: 32000000 })
        const metadata = await image.metadata()
        if (!["jpeg", "png", "webp"].includes(metadata.format)) throw invalid()
        return image.resize(width, height, { fit: "fill" }).png().bytes()
      },
      catch: invalid,
    })
    yield* fs.writeFile(output, data, { flag: "wx", mode: 0o600 })
    return {
      content: [
        {
          type: "text",
          text: `Resized to ${width} × ${height} pixels. Review the staged PNG before publishing.`,
        },
        ...(data.byteLength <= 48 * 1024
          ? [
              {
                type: "image",
                mimeType: "image/png",
                data: Buffer.from(data).toString("base64"),
              },
            ]
          : []),
      ],
      structuredContent: {
        width,
        height,
        bytes: data.byteLength,
        mimeType: "image/png",
      },
    }
  })
}

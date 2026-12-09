import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import {
  IMAGE_REFERENCES_MAX,
  ImageMadeSchema,
} from "@outer/gate/contracts/images"
import { Effect, Schema } from "effect"

export const IMAGES_SERVER_ID = "images"

export type ImageHostRequest = {
  prompt: string
  transparentBackground?: boolean
  referenceImagePaths?: ReadonlyArray<string>
  place?: string
}

export type ImageHostCall = (
  input: ImageHostRequest,
) => Effect.Effect<Schema.Json | undefined, Error>

const GenerateImageSchema = Schema.Struct({
  prompt: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "What to make, or for an edit, what to change in the reference images and what to keep",
  }),
  transparentBackground: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Make the image's background transparent",
    }),
  ),
  referenceImagePaths: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1)))
      .check(Schema.isMaxLength(IMAGE_REFERENCES_MAX))
      .annotate({
        description: `Up to ${String(IMAGE_REFERENCES_MAX)} PNG, JPEG or WebP images to edit or draw from, each by its absolute path or its path relative to your Task folder, such as the path this tool answered with`,
      }),
  ),
  place: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "Id of the place the reference images are in, as the places tool lists them; leave it out for your Task folder, where this tool writes its images, or the Task's place in use",
    }),
  ),
})

const inputSchema = () => {
  const document = Schema.toJsonSchemaDocument(GenerateImageSchema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

export const generateImageDescriptor: ManagedMcpServerTool = {
  name: "generate_image",
  description:
    "Make an image from a prompt with this Space's image service, or edit images: give up to five reference images, such as a picture to change or a style to follow, and say in the prompt what to change and what to keep. Files the person sent are under .outer/files/; name the place the reference images are in with place. The image is written under .outer/files/images/, and the answer names that path, which you can give as a reference image to edit it again. Your person sees the image only when you send it with send_message, naming that path in its files.",
  inputSchema: inputSchema(),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  image: true,
}

export function generateImage(
  host: ImageHostCall,
  args: Schema.Schema.Type<typeof Schema.JsonObject>,
) {
  return Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(GenerateImageSchema)(
      args,
    ).pipe(Effect.mapError((issue) => new Error(issue.toString().trim())))
    const request: ImageHostRequest = { prompt: input.prompt }
    if (input.transparentBackground !== undefined)
      request.transparentBackground = input.transparentBackground
    if (
      input.referenceImagePaths !== undefined &&
      input.referenceImagePaths.length > 0
    )
      request.referenceImagePaths = input.referenceImagePaths
    if (input.place !== undefined) request.place = input.place
    const answered = yield* host(request)
    const made = yield* Schema.decodeUnknownEffect(ImageMadeSchema)(
      answered,
    ).pipe(
      Effect.mapError(
        () => new Error("The Gateway's image answer was not readable."),
      ),
    )
    return JSON.stringify({
      path: made.path,
      mimeType: made.mimeType,
      bytes: made.sizeBytes,
      model: made.model,
      service: made.imageServiceId,
    })
  })
}

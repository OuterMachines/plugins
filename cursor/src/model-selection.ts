import { CursorModelSelectionSchema } from "#cursor/cursor-host-protocol"
import {
  CURSOR_DEFAULT_PROCESSOR_MODEL_ID,
  CURSOR_SDK_DEFAULT_MODEL_ID,
} from "#cursor/cursor-harness"
import { Schema } from "effect"

const PRESET_PREFIX = "cursor-preset:"
const SelectionJsonSchema = Schema.fromJsonString(CursorModelSelectionSchema)

export function cursorPresetModelId(
  selection: typeof CursorModelSelectionSchema.Type,
) {
  const params = selection.params
    ? [...selection.params].sort((left, right) =>
        left.id.localeCompare(right.id),
      )
    : undefined
  const json = Schema.encodeSync(SelectionJsonSchema)({
    id: selection.id,
    ...(params?.length ? { params } : {}),
  })
  return `${PRESET_PREFIX}${Buffer.from(json).toString("base64url")}`
}

export function cursorSdkModelSelection(modelId: string) {
  const id = modelId.trim()
  if (id.startsWith(PRESET_PREFIX))
    return Schema.decodeUnknownEffect(SelectionJsonSchema)(
      Buffer.from(id.slice(PRESET_PREFIX.length), "base64url").toString("utf8"),
    )
  return Schema.decodeUnknownEffect(CursorModelSelectionSchema)({
    id:
      id && id !== CURSOR_DEFAULT_PROCESSOR_MODEL_ID
        ? id
        : CURSOR_SDK_DEFAULT_MODEL_ID,
  })
}

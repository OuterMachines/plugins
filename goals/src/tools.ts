import type { ManagedMcpServerTool } from "@outer/gate/contracts/mcp"
import { TaskIdSchema } from "@outer/gate/contracts/task-refs"
import { Schema } from "effect"

export const GOALS_PLUGIN_ID = "goals"
export const GOALS_SERVER_ID = "goals"
export const GOAL_HANDLE_KIND = "goal"
export const GOALS_VIEW_PATH = "view.json"
export const GOALS_PAGES_PATH = "pages"

export const GOAL_TRACK_TOOL = "goal_track"
export const GOAL_MEASURE_TOOL = "goal_measure"
export const GOAL_UPDATE_TOOL = "goal_update"
export const GOAL_CLOSE_TOOL = "goal_close"
export const GOAL_READ_TOOL = "goal_read"
export const GOAL_LIST_TOOL = "goal_list"

const Text = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum))

const GoalIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
)

const ValueSchema = Schema.Number.check(Schema.isFinite())

export const GoalKindSchema = Schema.Literals(["one_time", "ongoing"])

const GoalOutcomeSchema = Schema.Literals(["met", "abandoned"])

export const GoalTrackInputSchema = Schema.Struct({
  statement: Text(400).annotate({ description: "The outcome, in a sentence." }),
  kind: GoalKindSchema,
  metric: Text(200).annotate({ description: "What number shows progress." }),
  method: Text(1000).annotate({ description: "How it is measured." }),
  baseline: ValueSchema,
  unit: Schema.optionalKey(Text(32)),
})

export const GoalMeasureInputSchema = Schema.Struct({
  goal: GoalIdSchema,
  value: ValueSchema,
  at: Schema.optionalKey(
    Schema.String.annotate({ description: "ISO time; default now." }),
  ),
  note: Schema.optionalKey(Text(500)),
  task: Schema.optionalKey(
    TaskIdSchema.annotate({
      description: "The full ID of a related child Task.",
    }),
  ),
})

export const GoalUpdateInputSchema = Schema.Struct({
  goal: GoalIdSchema,
  target: Schema.optionalKey(ValueSchema),
  statement: Schema.optionalKey(Text(400)),
  method: Schema.optionalKey(Text(1000)),
})

export const GoalCloseInputSchema = Schema.Struct({
  goal: GoalIdSchema,
  outcome: GoalOutcomeSchema,
  note: Schema.optionalKey(Text(500)),
})

export const GoalReadInputSchema = Schema.Struct({
  goal: GoalIdSchema,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
  ),
})

export const GoalListInputSchema = Schema.Struct({
  all: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Include ended goals." }),
  ),
})

const jsonSchemaOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.JsonObject)(
    Object.keys(document.definitions).length > 0
      ? { ...document.schema, $defs: document.definitions }
      : document.schema,
  )
}

const acts = (idempotentHint: boolean) => ({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint,
  openWorldHint: false,
})

const reads = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

export const GOAL_TOOLS: ReadonlyArray<ManagedMcpServerTool> = [
  {
    name: GOAL_TRACK_TOOL,
    description:
      "Track a goal you own, once the person said track. One open goal per Task; your children inherit it.",
    inputSchema: jsonSchemaOf(GoalTrackInputSchema),
    annotations: acts(false),
  },
  {
    name: GOAL_MEASURE_TOOL,
    description: "Record a reading of your goal's metric. Owner only.",
    inputSchema: jsonSchemaOf(GoalMeasureInputSchema),
    annotations: acts(false),
  },
  {
    name: GOAL_UPDATE_TOOL,
    description:
      "Set the target or change the statement or method, once the person agreed. Owner only.",
    inputSchema: jsonSchemaOf(GoalUpdateInputSchema),
    annotations: acts(true),
  },
  {
    name: GOAL_CLOSE_TOOL,
    description:
      "End your goal as met or abandoned, once the person agreed. History is kept. Owner only.",
    inputSchema: jsonSchemaOf(GoalCloseInputSchema),
    annotations: acts(true),
  },
  {
    name: GOAL_READ_TOOL,
    description: "Read a goal, its recent readings and linked Tasks.",
    inputSchema: jsonSchemaOf(GoalReadInputSchema),
    annotations: reads,
  },
  {
    name: GOAL_LIST_TOOL,
    description: "List this Space's goals.",
    inputSchema: jsonSchemaOf(GoalListInputSchema),
    annotations: reads,
  },
]

import {
  UI_DOCUMENT_CEILINGS,
  UI_DOCUMENT_PROTOCOL_REF,
  UI_DOCUMENT_SCHEMA_VERSION,
  UiDocumentIdentifierSchema,
  UiDocumentInstantSchema,
  UiDocumentPageIdSchema,
  UiDocumentSchema,
  type UiDocument,
  type UiDocumentNode,
} from "@outer/services/ui-document"
import { Effect, Schema } from "effect"
import type { Goal, Link, Reading } from "#goals/store"
import { GOALS_PAGES_PATH } from "#goals/tools"

export type GoalCard = {
  readonly goal: Goal
  readonly weekChange: number | null
}

type GoalPageCard = GoalCard & {
  readonly readings: ReadonlyArray<Reading>
  readonly links: ReadonlyArray<Link>
}

export type GoalsView = Omit<UiDocument, "root"> & {
  readonly root?: UiDocumentNode
}

type MetricNode = Extract<UiDocumentNode, { readonly kind: "metric" }>

type MutableMetric = { -readonly [Key in keyof MetricNode]: MetricNode[Key] }

type ViewStamp = {
  readonly revision: number
  readonly basis: string
  readonly schema: string
}

const TABLE_GOALS = UI_DOCUMENT_CEILINGS.maximumTableRows
export const VIEW_LINKS = 12
export const PAGE_POINTS = UI_DOCUMENT_CEILINGS.maximumChartPoints
const PAGE_READINGS = 30
const MIN_POINTS = 8

const textEncoder = new TextEncoder()

const isPageId = Schema.is(UiDocumentPageIdSchema)

const isTaskId = Schema.is(UiDocumentIdentifierSchema)

const measuredBy = (reading: Reading) => {
  const named = reading.task?.trim()
  if (named !== undefined && named.length > 0)
    return isTaskId(named)
      ? { columnKey: "task", text: "Task", taskId: named }
      : { columnKey: "task", text: named }
  return isTaskId(reading.by)
    ? { columnKey: "task", text: "Task", taskId: reading.by }
    : { columnKey: "task", text: "" }
}

export const goalPagePath = (id: string) => `${GOALS_PAGES_PATH}/${id}.json`

export const hasGoalPage = (goal: Goal) => isPageId(goal.id)

const unitOf = (goal: Goal) =>
  goal.unit !== null && goal.unit.trim().length > 0
    ? goal.unit.trim()
    : undefined

const shortNumber = (value: number) => String(Number(value.toFixed(2)))

const amount = (value: number, goal: Goal) => {
  const unit = unitOf(goal)
  return unit === undefined
    ? shortNumber(value)
    : `${shortNumber(value)} ${unit}`
}

const shownText = (text: string | undefined, fallback: string) =>
  text !== undefined && text.trim().length > 0 ? text.trim() : fallback

const chartUnit = (goal: Goal) => {
  const unit = unitOf(goal)
  return unit !== undefined &&
    textEncoder.encode(unit).byteLength <=
      UI_DOCUMENT_CEILINGS.maximumChartUnitBytes
    ? { unit }
    : {}
}

const isInstant = Schema.is(UiDocumentInstantSchema)

const currentOf = (goal: Goal) => goal.latest?.value ?? goal.baseline.value

const changeOf = (card: GoalCard) => {
  const { weekChange } = card
  if (weekChange === null) return {}
  const moved = Number(weekChange.toFixed(2))
  const change =
    moved === 0
      ? "No change in 7 days"
      : `${moved > 0 ? "+" : "−"}${shortNumber(Math.abs(moved))} in 7 days`
  return { change }
}

const rangeOf = (goal: Goal) =>
  goal.target === null
    ? {}
    : {
        range: {
          from: goal.baseline.value,
          to: goal.target,
          fromLabel: `Baseline ${amount(goal.baseline.value, goal)}`,
          toLabel: `Target ${amount(goal.target, goal)}`,
        },
      }

const kindOf = (goal: Goal) =>
  goal.kind === "ongoing" ? "Ongoing" : "One-time"

const envelopeOf = (documentId: string, stamp: ViewStamp) =>
  ({
    schemaVersion: UI_DOCUMENT_SCHEMA_VERSION,
    protocol: UI_DOCUMENT_PROTOCOL_REF,
    documentId,
    presentationInstanceId: documentId,
    revision: stamp.revision,
    status: "live",
    locale: "en-US",
    direction: "auto",
    projectionSchemaFingerprint: stamp.schema,
    projectionBasisRefs: [stamp.basis],
    actionManifestFingerprint: stamp.schema,
    visibilityBasisFingerprint: stamp.basis,
  }) as const

const fitsCeiling = (document: unknown) =>
  textEncoder.encode(JSON.stringify(document)).byteLength <=
    UI_DOCUMENT_CEILINGS.maximumCanonicalBytes &&
  Schema.is(UiDocumentSchema)(document)

const decoded = (document: unknown) =>
  Schema.decodeUnknownEffect(UiDocumentSchema)(document).pipe(
    Effect.mapError((cause) => new Error(cause.message)),
  )

function tableRow(card: GoalCard, index: number): UiDocumentNode {
  const { goal } = card
  const unit = unitOf(goal)
  const statement = shownText(goal.statement, goal.id)
  const metric: MutableMetric = {
    kind: "metric",
    nodeId: `goal-${String(index)}-metric`,
    layout: "row",
    label: statement,
    value: currentOf(goal),
    detail: goal.target === null ? "\u2014" : amount(goal.target, goal),
    ...changeOf(card),
    ...rangeOf(goal),
  }
  if (unit !== undefined) metric.unit = unit
  const updated = goal.latest?.at ?? goal.baseline.at
  if (isInstant(updated)) metric.noteAt = updated
  return hasGoalPage(goal)
    ? {
        kind: "page_link",
        nodeId: `goal-${String(index)}-row`,
        page: goal.id,
        accessibleName: `Open ${statement}`,
        children: [metric],
      }
    : metric
}

export function buildGoalsView(
  cards: ReadonlyArray<GoalCard>,
  stamp: ViewStamp,
): Effect.Effect<GoalsView, Error> {
  const envelope = envelopeOf("goals.space", stamp)
  if (cards.length === 0) return Effect.succeed(envelope)
  const documentWith = (rows: number) => {
    const listed = cards.slice(0, rows)
    const more = cards.length - listed.length
    const table: UiDocumentNode = {
      kind: "metric_table",
      nodeId: "goals",
      caption: "Open goals",
      columns: {
        label: "Goal",
        range: "Progress",
        value: "Current",
        detail: "Target",
        change: "Last 7 days",
        note: "Updated",
      },
      children: listed.map(tableRow),
    }
    return {
      ...envelope,
      root:
        more > 0
          ? {
              kind: "stack",
              nodeId: "goals-view",
              gap: "normal",
              children: [
                table,
                {
                  kind: "text",
                  nodeId: "goals-more",
                  text: `${String(more)} more open ${more === 1 ? "goal" : "goals"}`,
                  tone: "muted",
                },
              ],
            }
          : table,
    }
  }
  let rows: number = Math.min(cards.length, TABLE_GOALS)
  while (rows > 1 && !fitsCeiling(documentWith(rows)))
    rows = Math.max(1, Math.floor(rows * 0.75))
  return decoded(documentWith(rows))
}

function taskRows(card: GoalPageCard): ReadonlyArray<UiDocumentNode> {
  const { goal } = card
  const links = card.links.slice(0, VIEW_LINKS)
  const unlisted = goal.links.count - links.length
  return [
    {
      kind: "task_reference",
      nodeId: "goal-owner",
      taskId: goal.owner,
      label: "Owns this goal",
    },
    ...links.map(
      (link, row): UiDocumentNode => ({
        kind: "task_reference",
        nodeId: `goal-task-${String(row)}`,
        taskId: link.taskId,
      }),
    ),
    ...(unlisted > 0
      ? [
          {
            kind: "text",
            nodeId: "goal-tasks-more",
            text: `${String(unlisted)} more linked ${unlisted === 1 ? "Task" : "Tasks"}`,
            tone: "muted",
          } satisfies UiDocumentNode,
        ]
      : []),
  ]
}

function readingsTable(card: GoalPageCard): ReadonlyArray<UiDocumentNode> {
  const shown = card.readings.slice(0, PAGE_READINGS)
  if (shown.length === 0) return []
  return [
    {
      kind: "table",
      nodeId: "goal-readings",
      caption: "Readings",
      columns: [
        { key: "value", label: "Value" },
        { key: "note", label: "Note" },
        { key: "at", label: "Date", align: "end" },
        { key: "task", label: "Measured by" },
      ],
      rows: shown.map((reading, row) => ({
        rowId: `reading-${String(row)}`,
        cells: [
          { columnKey: "value", text: amount(reading.value, card.goal) },
          { columnKey: "note", text: reading.note?.trim() ?? "" },
          isInstant(reading.at)
            ? { columnKey: "at", at: reading.at }
            : { columnKey: "at", text: "" },
          measuredBy(reading),
        ],
      })),
    },
  ]
}

export function buildGoalPage(
  card: GoalPageCard,
  stamp: ViewStamp,
): Effect.Effect<GoalsView, Error> {
  const { goal } = card
  const unit = unitOf(goal)
  const statement = shownText(goal.statement, goal.id)
  const titled = {
    ...envelopeOf(`goals.page.${goal.id}`, stamp),
    title: statement,
  }
  const envelope = isTaskId(goal.owner)
    ? { ...titled, talkTo: goal.owner }
    : titled
  const figure: MutableMetric = {
    kind: "metric",
    nodeId: "goal-figure",
    label: shownText(goal.metric, "Current"),
    value: currentOf(goal),
    ...changeOf(card),
    ...rangeOf(goal),
  }
  if (unit !== undefined) figure.unit = unit
  if (goal.target === null)
    figure.detail = `Baseline ${amount(goal.baseline.value, goal)}`
  const documentWith = (points: number) => ({
    ...envelope,
    root: {
      kind: "split",
      nodeId: "goal",
      main: [
        figure,
        {
          kind: "line_chart",
          nodeId: "goal-chart",
          label: shownText(goal.metric, "Readings"),
          headline: "none",
          points: card.readings
            .slice(0, points)
            .map((reading) => ({ at: reading.at, value: reading.value }))
            .reverse(),
          ...(goal.target === null ? {} : { target: goal.target }),
          ...chartUnit(goal),
        },
        {
          kind: "stack",
          nodeId: "goal-tasks",
          gap: "compact",
          children: taskRows(card),
        },
        ...readingsTable(card),
      ],
      aside: [
        {
          kind: "key_value",
          nodeId: "goal-properties",
          entries: [
            { key: "kind", label: "Kind", value: kindOf(goal) },
            {
              key: "metric",
              label: "Metric",
              value: shownText(goal.metric, "None"),
            },
            {
              key: "target",
              label: "Target",
              value: goal.target === null ? "None" : amount(goal.target, goal),
            },
            {
              key: "baseline",
              label: "Baseline",
              value: amount(goal.baseline.value, goal),
            },
            isTaskId(goal.owner)
              ? { key: "budget", label: "Budget", taskBudget: goal.owner }
              : { key: "budget", label: "Budget", value: "" },
            isInstant(goal.createdAt)
              ? { key: "started", label: "Started", at: goal.createdAt }
              : { key: "started", label: "Started", value: "" },
          ],
        },
      ],
    },
  })
  let points: number = PAGE_POINTS
  while (points > MIN_POINTS && !fitsCeiling(documentWith(points)))
    points = Math.floor(points / 2)
  return decoded(documentWith(points))
}

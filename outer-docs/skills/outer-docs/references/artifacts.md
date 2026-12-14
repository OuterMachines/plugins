# Artifacts

An artifact is a page you make for the person to look at or use: a chart, a
dashboard, a timetable, a comparison, a calculator. It lives in the Space's
folder at `.outer/artifacts/<name>/`, and the person opens it from your message
on the web, the desktop app or their phone.

## Make one

1. With `tools.files.task` and `action: "write"`, write the files to your branch at
   `<Folder>/.outer/artifacts/<name>/` from your Task folder, such as
   `folder/.outer/artifacts/caltrain-weekday/`; no checkout is needed. `<name>`
   is short, lowercase and dashed.
   - `page.tsx`: a React component, the default export, built from the kit
     below.
   - `artifact.json`: `{"title": "...", "description": "..."}`. The title is
     what the person's card and window show; at most 120 characters.
   - Any data or images it imports, beside it.
2. Send it with `tools.tasks.sendMessage`, passing
   `files: [{"path": "<Folder>/.outer/artifacts/<name>"}]`
   and a line of text saying what it shows. Outer builds the page when you send
   it; if it does not build, nothing is sent and the answer names the file and
   the error, so fix it and send again.
3. Merge it with your other changes when it belongs in the Space's folder, so
   it is kept there and can be changed later. A message keeps the version you
   sent, whatever happens to the folder after.

To change an artifact, edit its files and send it again. The person sees each
version you sent as its own card.

## What a page can do

- Import only `react`, `@outer/artifact` and files in its own folder:
  `.tsx`, `.ts`, `.jsx`, `.js`, `.json`, and images (`.png`, `.jpg`, `.gif`,
  `.webp`, `.svg`, which import as a URL for `src`). At most 64 files and
  4 MiB.
- It has no network: no `fetch`, no web fonts, no outside images or scripts.
  Put the data it shows in its files, as constants or a `.json` file you
  import.
- It keeps state with React hooks while it is open; nothing it stores lasts.
- Links do not open. Name a source in `Page`'s `sources` instead.
- It follows the person's light or dark theme and the app's colors. Use the
  kit's components, which fit a phone's width; avoid fixed widths and colors of
  your own.

## The kit

Import what you use: `import { Page, Section, Metrics } from "@outer/artifact"`.

| Component | Props |
| --- | --- |
| `Page` | `title`, `summary?`, `width?: "column" \| "wide"`, `sources?: string[]`, children. Every page's outermost component. |
| `Section` | `heading?`, `caption?`, children |
| `Text` | `tone?: "default" \| "muted"`, `size?: "default" \| "small"`, children |
| `Stack` | `direction?: "column" \| "row"`, `gap?` (pixels), children |
| `Grid` | `minColumnWidth?` (pixels, 220 by default), children |
| `Card` | `title?`, children |
| `Metrics` | `metrics: {label, value, detail?, tone?}[]`: large numbers in a row |
| `BarChart` | `data: {label, value}[]`, `highlight?` (index), `height?`, `caption?`, `format?: (value) => string` |
| `LineChart` | `data: {label, value}[]`, `height?`, `caption?`, `format?` |
| `Table` | `columns: (string \| {label, align?})[]`, `rows: cell[][]`; a cell is a string, a number (aligned right) or `{text, tone?, align?}` |
| `Segmented` | `options: {value, label}[]`, `value`, `onChange`, `label?`: pick one of a few |
| `Slider` | `label`, `value`, `min`, `max`, `step?`, `onChange`, `format?` |
| `Input` | `label`, `value`, `onChange`, `placeholder?`, `kind?: "text" \| "number"` |
| `Button` | `onClick`, `variant?: "primary" \| "secondary"`, `disabled?`, children |
| `Callout` | `tone?`, `title?`, children |
| `Badge` | `tone?`, children |
| `Progress` | `value`, `max?`, `label?`, `tone?` |
| `List` | `items: ReactNode[]`, `ordered?` |
| `Code` | children: preformatted text |
| `Image` | `src`, `alt`, `caption?` |
| `Divider` | none |

`tone` is `"neutral"`, `"info"`, `"success"`, `"warning"` or `"danger"`.
`color` names one of Outer's palette colors: `rose`, `coral`, `amber`,
`yellow`, `lime`, `moss`, `teal`, `sky` (the charts' own), `indigo`, `violet`,
`slate`, `white`, `grey` or `charcoal`. `BarChart` and `LineChart` take it for
the whole chart, and a chart point, a metric, a table cell, a `Badge` and a
`Progress` take it for themselves.
Plain elements such as `<div>`, `<svg>` and `<strong>` work too, for what the
kit does not cover.

## Example

`.outer/artifacts/caltrain-weekday/page.tsx`:

```tsx
import { useState } from "react"
import { BarChart, Metrics, Page, Section, Segmented, Table } from "@outer/artifact"
import trains from "./trains.json"

export default function CaltrainPage() {
  const [direction, setDirection] = useState<"north" | "south">("north")
  const shown = trains.filter((train) => train.direction === direction)
  return (
    <Page
      title="Caltrain weekday departures from Mountain View"
      summary="Pick a direction; the chart and the timetable follow."
      sources={["caltrain.com weekday timetable"]}
    >
      <Segmented
        options={[
          { value: "north", label: "Northbound" },
          { value: "south", label: "Southbound" },
        ]}
        value={direction}
        onChange={setDirection}
      />
      <Metrics metrics={[{ label: "Trains", value: shown.length }]} />
      <Section heading="Departures per hour">
        <BarChart data={shown.map((train) => ({ label: train.hour, value: train.count }))} />
      </Section>
      <Section heading="Timetable">
        <Table
          columns={["Train", "Leaves", "Arrives"]}
          rows={shown.map((train) => [train.number, train.leaves, train.arrives])}
        />
      </Section>
    </Page>
  )
}
```

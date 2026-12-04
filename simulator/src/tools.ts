const place = {
  type: "string",
  description:
    "The simulator to act in, as the places tool names it, such as simulator-iphone-17-pro-1a2b3c4d. Leave it out for the first simulator attached to the Space.",
}

const ref = {
  type: "string",
  description:
    "An element's ref from the latest snapshot, such as @e12. Refs go stale after the screen changes; take a new snapshot then.",
}

const selector = {
  type: "string",
  description:
    'A selector for the element instead of a ref, such as label="General", id="login" or role=button text="Continue".',
}

const settle = {
  type: "boolean",
  description:
    "Wait until the screen stops changing and answer with what changed. Defaults to true.",
}

type ToolProperty = {
  readonly type: string
  readonly description?: string
  readonly enum?: ReadonlyArray<string>
}

const object = (
  properties: Readonly<Record<string, ToolProperty>>,
  required: ReadonlyArray<string> = [],
) => ({
  type: "object",
  properties: { ...properties, place },
  required: [...required],
  additionalProperties: false,
})

export const simulatorReads = ["snapshot", "screenshot"] as const

export const simulatorFiles = ["screenshot", "record"] as const

export const simulatorTools = [
  {
    name: "open",
    description:
      "Open an app by its bundle id or name, such as com.apple.Preferences or Settings, or a URL or deep link, on the simulator, booting it without a window first when it is shut down. Answers with the app's screen as an interactive snapshot with @refs. Call it before the other tools.",
    inputSchema: object({
      app: {
        type: "string",
        description:
          "The app's bundle id or name. Leave it out to open url in the app that owns it, or to keep the app already in front.",
      },
      url: { type: "string", description: "A URL or deep link to open." },
      relaunch: {
        type: "boolean",
        description: "Quit the app first so it starts fresh.",
      },
    }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "snapshot",
    description:
      "The screen's accessibility tree: each element with a ref such as @e12, its role and label, which press and fill take. Use it to decide what to do next and to check what a step did.",
    inputSchema: object({
      interactiveOnly: {
        type: "boolean",
        description:
          "Only elements you can act on. Defaults to true; false gives every element.",
      },
      scope: {
        type: "string",
        description: "A ref or selector to read only that part of the screen.",
      },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "press",
    description:
      "Tap an element by its ref or a selector, or a point in screen points when no element fits. With settle, answers with what changed on the screen.",
    inputSchema: object({
      ref,
      selector,
      x: { type: "number", description: "Screen point x, with y." },
      y: { type: "number", description: "Screen point y, with x." },
      settle,
    }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "fill",
    description:
      "Replace the text of a field, found by its ref or a selector, with text.",
    inputSchema: object({ ref, selector, text: { type: "string" }, settle }, [
      "text",
    ]),
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "type",
    description:
      "Type text into the field that has focus, after what it holds.",
    inputSchema: object({ text: { type: "string" } }, ["text"]),
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "scroll",
    description: "Scroll the screen.",
    inputSchema: object(
      {
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right", "top", "bottom"],
        },
        amount: {
          type: "number",
          description:
            "How far, as a share of the screen. Defaults to most of it.",
        },
        settle,
      },
      ["direction"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "back",
    description: "Go back a screen in the app.",
    inputSchema: object({ settle }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "home",
    description: "Go to the home screen.",
    inputSchema: object({}),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "screenshot",
    description:
      "A PNG of the simulator's screen, kept as a file of the Task. A screenshot does not prove a step worked; check with a snapshot.",
    inputSchema: object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "record",
    description:
      "Record the simulator's screen to a video: start, then stop, which answers with the video, kept as a file of the Task.",
    inputSchema: object(
      {
        action: { type: "string", enum: ["start", "stop"] },
        showTouches: {
          type: "boolean",
          description:
            "On start: draw a mark where each tap landed. Stop then re-encodes the whole video to add them, a few seconds for a short clip and longer for a long one. Defaults to false.",
        },
      },
      ["action"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "install",
    description:
      "Install an app on the simulator from an .app folder or .ipa file on the simulator's computer, such as the one xcodebuild built in a place on that computer.",
    inputSchema: object(
      {
        path: {
          type: "string",
          description: "The app's absolute path on the simulator's computer.",
        },
      },
      ["path"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "settings",
    description:
      "Change a setting of the simulator: appearance (light or dark), text-size, location (latitude and longitude), animations, wifi, airplane, a permission for app, or clear-app-state for app.",
    inputSchema: object(
      {
        setting: {
          type: "string",
          enum: [
            "appearance",
            "text-size",
            "location",
            "animations",
            "wifi",
            "airplane",
            "permission",
            "clear-app-state",
          ],
        },
        state: {
          type: "string",
          description:
            "The value, such as dark, light, on, off, grant, deny or a text size.",
        },
        app: {
          type: "string",
          description: "The app a permission or clear-app-state is for.",
        },
        permission: {
          type: "string",
          description: "The permission, such as camera, photos or location.",
        },
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      ["setting"],
    ),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
] as const

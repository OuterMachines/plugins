export const REX_PLUGIN_ID = "rex"
export const REX_SERVER_ID = "rex"
export const REX_PLACE_ID = "rex"
export const REX_LOOK_TOOL = "rex_look"
export const REX_TOOL = "rex"
export const REX_HAND_OVER_TOOL = "rex_hand_over"
export const REX_OLDEST_REVISION = 19

const place = {
  type: "string",
  description:
    "The Rex place to act in, from tools.places.list({}), such as rex or rex@<computer>. Leave it out for the first Rex attached to the Space.",
}

const args = {
  type: "array",
  items: { type: "string" },
  description:
    'The rex command\'s arguments after "rex", one word each, with no shell in between, such as ["window", "new", "Tests", "--keep-open", "--", "npm", "test"].',
}

import { LOOK_METHODS, LOOK_OPS } from "#rex/commands"

export const rexReads = [REX_LOOK_TOOL] as const

export const rexTools = [
  {
    name: REX_LOOK_TOOL,
    description:
      'Look at Rex on the place\'s computer without changing anything; it never asks first. Give op and only the fields it takes: ls, whoami, version, server_status, block_types, api_list, skill_show; capture (block, session, window, trim, unwrap, format); wait (block, session, window, for, such as "30s"); session_inspect (session); window_ls (session); window_inspect (window, session); block_ls (session); block_inspect (block, session, window); block_call (method, one of process, modes, input_mode, size, title, pwd, ports, program_status or format; block, session); client_ls (session); actions (client); api_describe (method); help (command, such as ["send"]). Start with {"op": "skill_show"} and follow Rex\'s guide: each command it shows for looking maps onto an op here, and every other command goes through rex. Without session, block or window it looks at this Task\'s own Rex session.',
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: [...LOOK_OPS] },
        block: {
          type: "string",
          description: "A terminal (a pane), by its block id or label.",
        },
        session: {
          type: "string",
          description:
            "A Rex session by its id or label, to look at one of the person's sessions.",
        },
        window: { type: "string", description: "A tab by its id or label." },
        client: {
          type: "string",
          description: "A Rex app by its client label or id, for actions.",
        },
        method: {
          type: "string",
          description: `For block_call one of ${LOOK_METHODS.join(", ")}; for api_describe a Rex API method such as session.view.`,
        },
        trim: {
          type: "boolean",
          description: "Leave out trailing blank lines.",
        },
        unwrap: { type: "boolean", description: "Join soft-wrapped lines." },
        format: { type: "string", enum: ["text", "html"] },
        for: {
          type: "string",
          description: "How long wait waits at most, such as 30s or 5m.",
        },
        command: {
          type: "array",
          items: { type: "string" },
          description:
            'The rex command to read help for, such as ["window", "new"].',
        },
        place,
      },
      required: ["op"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: REX_TOOL,
    description:
      'Run a rex command that acts, on the Rex server of the place\'s computer, such as run, window new, split, send, send-key, focus or block close, as args: the command path first, then each flag on its own (--name value, --name=value or -x value; a boolean bare or =true/=false), and free text after "--", such as ["send", "-b", "Tests", "--", "npm test"]. Anything Outer cannot read for sure is refused, and so are rex do and Lua, and typing other than through send and send-key. Commands act in this Task\'s own Rex session, made on the first call that needs it, unless they name another session with -s; a call that names a session, or only reads Rex as a whole, such as ls or version, makes none. Under the Space\'s acting setting it asks the person first, showing what it will do and the whole command. Typing into a terminal that does not show what is typed, such as a password prompt, is refused: hand it over with tools.rex.rex_hand_over.',
    inputSchema: {
      type: "object",
      properties: { args, place },
      required: ["args"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: REX_HAND_OVER_TOOL,
    description:
      "Hand a terminal to the person, such as for a password, a passphrase or a sign-in only they should type. The card names the place and the terminal and waits until they press Continue; then read the terminal again with tools.rex.rex_look and op capture.",
    inputSchema: {
      type: "object",
      properties: {
        block: {
          type: "string",
          description:
            "The terminal to hand over, by its block id or label. Leave it out for the first terminal of this Task's Rex session.",
        },
        say: {
          type: "string",
          description:
            "What the person should do there, such as Type your sudo password.",
        },
        place,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
]

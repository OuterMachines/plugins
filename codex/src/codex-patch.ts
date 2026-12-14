import {
  PLACE_OUTPUT_READ_MIN_BYTES,
  placeFolderAwaitsCheckoutMessage,
  placeFolderOfPath,
  placeOutputFollowing,
} from "@outer/gate/contracts/place-call"
import {
  type ExecutorPorts,
  type ExecutorToolCall,
  type ExecutorToolResult,
  workspaceRefusal,
} from "@outer/processor/executor"
import type { PlaceAnswer, PlaceOperation } from "@outer/services/place"
import type { Schema } from "effect"
import {
  CODEX_RUNTIME_PACK_ENTRYPOINT,
  CODEX_RUNTIME_PACK_ID,
} from "#codex/codex-harness"

type Operate = (
  operation: PlaceOperation,
  cleanup?: boolean,
) => Promise<PlaceAnswer>

function stagePatch(patch: string, directory: string) {
  const lines = patch.replaceAll("\r\n", "\n").trimEnd().split("\n")
  if (
    patch.includes("\0") ||
    lines[0] !== "*** Begin Patch" ||
    lines.at(-1) !== "*** End Patch"
  )
    throw new Error("Use a complete Codex Begin Patch block.")
  const files = new Map<string, string>()
  let canMove = false
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i] ?? ""
    const header =
      /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/u.exec(line)
    if (!header) {
      canMove = false
      if (
        line.includes("\r") ||
        (line.trimStart().startsWith("***") && line !== "*** End of File")
      )
        throw new Error(
          "Unknown patch header. Pass the Place separately from the patch.",
        )
      continue
    }
    if (header[1] === "Move to" && !canMove)
      throw new Error("Move to must follow Update File.")
    canMove = header[1] === "Update File"
    const path = (header[2] ?? "").replace(/^\.\//u, "")
    if (
      path !== path.trim() ||
      path.includes("\r") ||
      path.includes("\\") ||
      /^([A-Za-z]:|~)/u.test(path) ||
      path.split("/").some((piece) => !piece || piece === "." || piece === "..")
    )
      throw new Error("Use Task-relative workspace paths without traversal.")
    const staged = files.get(path) ?? `${directory}/file-${files.size}`
    files.set(path, staged)
    lines[i] = `*** ${header[1]}: ${staged}`
  }
  if (!files.size) throw new Error("The patch does not name a file.")
  return { source: lines.join("\n"), files }
}

async function runPatch(operate: Operate, source: string, signal: AbortSignal) {
  const started = await operate({
    kind: "process.start",
    argv: [
      {
        runtimePack: {
          packId: CODEX_RUNTIME_PACK_ID,
          entrypoint: CODEX_RUNTIME_PACK_ENTRYPOINT,
        },
      },
      "--codex-run-as-apply-patch",
      source,
    ],
    stderr: "stdout",
  })
  if (started.kind !== "process.start")
    throw new Error("The selected Place did not start its Codex Runtime Pack.")
  const processId = started.processId
  let from = { stdout: 0, stderr: 0 }
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + 60_000
  let finished = false
  try {
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      const answer = await operate({
        kind: "process.output",
        processId,
        from,
        waitMs: 1_000,
        maxBytes: PLACE_OUTPUT_READ_MIN_BYTES,
      })
      if (answer.kind !== "process.output")
        throw new Error("The Place did not return the Codex patch output.")
      const next = placeOutputFollowing(from, answer.output)
      if (!next.ok) throw new Error(next.reason)
      from = next.reached
      for (const piece of answer.output)
        if (text.length < PLACE_OUTPUT_READ_MIN_BYTES)
          text += decoder.decode(Buffer.from(piece.data, "base64"), {
            stream: true,
          })
      if (answer.exit !== null) {
        finished = true
        text += decoder.decode()
        return { ok: answer.exit.exitCode === 0, text: text.trimEnd() }
      }
    }
    throw new Error("The Codex patch operation timed out.")
  } finally {
    if (!finished) await operate({ kind: "process.stop", processId }, true)
  }
}

async function read(
  operate: Operate,
  path: string,
  realRoots: ReadonlyArray<string>,
) {
  const info = await operate({ kind: "file.stat", path, realRoots })
  if (info.kind !== "file.stat")
    throw new Error("The Place did not report the type of " + path)
  if (!info.exists) return undefined
  if (info.type !== "file")
    throw new Error("Patches require a regular file at " + path)
  const result = await operate({ kind: "file.read", path, realRoots })
  if (
    result.kind !== "file.read" ||
    Buffer.byteLength(result.content, "base64") !== result.size
  )
    throw new Error("The Place did not return all of " + path)
  return result.content
}

const digest = async (content: string | undefined) =>
  content === undefined
    ? undefined
    : Buffer.from(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(content),
        ),
      ).toString("hex")

export async function codexPatch(input: {
  readonly ports: ExecutorPorts
  readonly call: ExecutorToolCall
  readonly args: Readonly<Record<string, Schema.Json>>
  readonly place: string
  readonly folderNames: ReadonlyArray<string>
}): Promise<ExecutorToolResult> {
  const { ports, call, args, place, folderNames } = input
  const places = ports.places
  if (!places || typeof args.patch !== "string")
    return workspaceRefusal("Choose a Place and supply a Codex patch.")
  let next = 0
  const operate: Operate = async (operation, cleanup = false) => {
    if (!cleanup) call.signal.throwIfAborted()
    const answer = await places.call(
      {
        placeId: place,
        toolName: call.name,
        toolCallId: `${call.toolCallId}:patch:${next++}`,
        approvedBy: call.toolCallId,
        operation,
      },
      cleanup ? undefined : { signal: call.signal },
    )
    if (!answer.ok) throw new Error(answer.message)
    return answer.answer
  }
  const completed: string[] = []
  let writing: string | undefined
  try {
    const directory = "temporary/.codex-patch-" + crypto.randomUUID()
    const { source, files } = stagePatch(args.patch, directory)
    const session = await operate({ kind: "session" })
    if (session.kind !== "session")
      return workspaceRefusal("The Place did not provide a Task workspace.")
    const folder = session.folder
    const scratchRoots = [folder]
    const scratch = `${folder}/${directory}`
    const originals = new Map<
      string,
      {
        stage: string
        roots: ReadonlyArray<string>
        before: string | undefined
      }
    >()
    await operate({
      kind: "file.mkdir",
      path: scratch,
      realRoots: scratchRoots,
    })
    try {
      for (const [name, staged] of files) {
        const path = `${folder}/${name}`
        const binding = placeFolderOfPath({ folderNames, folder, path })
        const roots =
          binding === undefined
            ? [folder]
            : [folder, ...(session.folders ?? []).map((copy) => copy.folder)]
        if (binding !== undefined) {
          const location = await operate({
            kind: "file.stat",
            path: `${folder}/${binding}`,
          })
          if (location.kind !== "file.stat" || !location.exists)
            return workspaceRefusal(
              placeFolderAwaitsCheckoutMessage({
                path: name,
                folderName: binding,
                place,
                written: true,
              }),
            )
        }
        const content = await read(operate, path, roots)
        const stage = `${folder}/${staged}`
        if (content !== undefined)
          await operate({
            kind: "file.write",
            path: stage,
            content,
            realRoots: scratchRoots,
          })
        originals.set(path, { stage, roots, before: await digest(content) })
      }
      const result = await runPatch(operate, source, call.signal)
      let output = result.text
      for (const [name, stage] of [...files].reverse())
        output = output.replaceAll(stage, () => name)
      if (!result.ok)
        return workspaceRefusal(
          output || "The Codex Runtime Pack could not apply the patch.",
        )
      const unchanged = async (
        path: string,
        roots: ReadonlyArray<string>,
        before: string | undefined,
      ) => {
        if ((await digest(await read(operate, path, roots))) !== before)
          throw new Error(
            "The workspace file changed during patching. Read it again before editing " +
              path,
          )
      }
      if (originals.size > 1)
        for (const [path, { roots, before }] of originals)
          await unchanged(path, roots, before)
      for (const [path, { stage, roots, before }] of originals) {
        const content = await read(operate, stage, scratchRoots)
        if ((await digest(content)) === before) continue
        await unchanged(path, roots, before)
        writing = path
        await operate(
          content === undefined
            ? { kind: "file.remove", path, realRoots: roots }
            : { kind: "file.write", path, content, realRoots: roots },
        )
        completed.push(path)
        writing = undefined
      }
      return {
        content: [{ type: "text", text: output || "Patch applied." }],
        details: { files: completed },
      }
    } finally {
      await operate(
        {
          kind: "file.remove",
          path: scratch,
          recursive: true,
          realRoots: scratchRoots,
        },
        true,
      ).catch(() =>
        ports.log("Codex could not remove its temporary patch files."),
      )
    }
  } catch (error) {
    return workspaceRefusal(
      [
        error instanceof Error
          ? error.message
          : "Codex could not apply this patch.",
        completed.length
          ? `Completed file changes: ${completed.join(", ")}.`
          : "",
        writing
          ? `Check ${writing} before retrying. Its write was not confirmed.`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    )
  }
}

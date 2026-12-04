import { createRequire } from "node:module"
import { decodeBoundedArchive } from "@outer/utils/bounded-archive"
import {
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
} from "effect"
import { loadCursorSdkFromPack } from "#cursor/cursor-agent-host-main"
import { runtimePackNpmPins } from "#cursor/runtime-pack-pins"
import {
  createEnvelopeReadableStream,
  encodeEnvelope,
} from "@connectrpc/connect/protocol"

type CursorScriptedWire = {
  readonly supports: (path: string) => boolean
  readonly request: (path: string, bytes: Uint8Array) => Schema.Json
  readonly response: (path: string, value: Schema.Json) => Uint8Array
  readonly append: (bytes: Uint8Array) => {
    readonly requestId: string
    readonly message: Schema.Json
  }
  readonly streamId: (bytes: Uint8Array) => string
  readonly message: (value: Schema.Json) => Uint8Array
  readonly errorDetailsType: () => string
  readonly conversationTooLong: (detail: string) => Uint8Array
}
const WireSchema = Schema.declare<CursorScriptedWire>(
  (value): value is CursorScriptedWire =>
    [
      "supports",
      "request",
      "response",
      "append",
      "streamId",
      "message",
      "errorDetailsType",
      "conversationTooLong",
    ].every(
      (name) =>
        Predicate.hasProperty(value, name) && Predicate.isFunction(value[name]),
    ),
)
const CODEC_EXPORTS = `
R_t();YQt();QQt();sDe();ks();
const methods=new Map([qje,J_t,ZQt,Cg].flatMap(service=>Object.values(service.methods).map(method=>["/"+service.typeName+"/"+method.name,method])));
export const outerScriptedWire={
  supports:path=>methods.has(path),
  request:(path,bytes)=>methods.get(path).I.fromBinary(bytes).toJson(),
  response:(path,value)=>methods.get(path).O.fromJson(value).toBinary(),
  append:bytes=>{const append=Vge.fromBinary(bytes);return {requestId:append.requestId.requestId,message:Oa.fromBinary(append.dataBinary.length>0?append.dataBinary:new Uint8Array(Buffer.from(append.data,"hex"))).toJson()};},
  streamId:bytes=>wc.fromBinary(bytes).requestId,
  message:value=>X3.fromJson(value).toBinary(),
  errorDetailsType:()=>ou.typeName,
  conversationTooLong:detail=>new ou({error:Tt.CONVERSATION_TOO_LONG,details:new t2({title:"Conversation too long",detail,isRetryable:false})}).toBinary(),
};
`
const CURSOR_PLUGIN_PACKAGE = "@outer/plugin-cursor/package.json"
const CURSOR_SDK_PACKAGE = "@cursor/sdk"

const CURSOR_SDK_MODULE_FILE = "dist/bundled/index.js"

const installedCursorSdk = Effect.gen(function* () {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const searched = [
    process.env.OUTER_PRODUCT_DISTRIBUTION_ROOT,
    process.cwd(),
  ].flatMap((root) =>
    root === undefined || root.trim() === "" ? [] : [path.resolve(root)],
  )
  for (const root of searched) {
    const found = Result.try(() =>
      createRequire(
        createRequire(path.join(root, "package.json")).resolve(
          CURSOR_PLUGIN_PACKAGE,
        ),
      ).resolve(CURSOR_SDK_PACKAGE),
    )
    if (Result.isSuccess(found))
      return Option.some(yield* fs.readFileString(found.success))
  }
  return Option.none<string>()
})

const sha256Of = (bytes: Uint8Array) =>
  `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`

const pinnedCursorSdk = Effect.gen(function* () {
  const pinned = runtimePackNpmPins.package
  const leaf = pinned.packageName.split("/").at(-1) ?? pinned.packageName
  const address = `https://registry.npmjs.org/${pinned.packageName}/-/${leaf}-${runtimePackNpmPins.version}.tgz`
  const declared = pinned.files.find(
    (file) => file.path === CURSOR_SDK_MODULE_FILE,
  )
  if (declared === undefined)
    return yield* Effect.fail(
      new Error(
        `Cursor's pinned SDK ${runtimePackNpmPins.version} lists no ${CURSOR_SDK_MODULE_FILE}.`,
      ),
    )
  const tarball = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(address, { signal })
      if (!response.ok)
        throw new Error(`${address} answered HTTP ${response.status}.`)
      return new Uint8Array(await response.arrayBuffer())
    },
    catch: (cause) =>
      new Error(`Cursor's SDK could not be downloaded from ${address}.`, {
        cause,
      }),
  }).pipe(Effect.timeout("2 minutes"))
  if (
    tarball.byteLength !== pinned.bytes ||
    sha256Of(tarball) !== pinned.tarballSha256
  )
    return yield* Effect.fail(
      new Error(`${address} is not Cursor's pinned SDK.`),
    )
  const files = yield* decodeBoundedArchive({
    bytes: tarball,
    mediaType: "application/gzip",
    stripRoot: "package",
    maximumExpandedBytes: pinned.totalBytes + 1024 * (pinned.files.length + 64),
    maximumFiles: pinned.files.length + 64,
    include: new Set([CURSOR_SDK_MODULE_FILE]),
  })
  const module = files.find((file) => file.path === CURSOR_SDK_MODULE_FILE)
  if (
    module === undefined ||
    module.bytes.byteLength !== declared.bytes ||
    sha256Of(module.bytes) !== declared.sha256
  )
    return yield* Effect.fail(
      new Error(
        `Cursor's pinned SDK from ${address} does not hold its pinned ${CURSOR_SDK_MODULE_FILE}.`,
      ),
    )
  return new TextDecoder().decode(module.bytes)
})

const cursorSdkSource = installedCursorSdk.pipe(
  Effect.flatMap(
    Option.match({
      onSome: Effect.succeed,
      onNone: () => pinnedCursorSdk,
    }),
  ),
)

export const loadCursorScriptedWire = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: "outer-cursor-scripted-",
  })
  const source = yield* cursorSdkSource
  if (
    !source.includes('qje={typeName:"agent.v1.AgentService"') ||
    !source.includes('"ErrorDetails|1 error #0|2 details #1') ||
    !source.includes('"CustomErrorDetails|1 title 9|2 detail 9') ||
    !source.includes('[43,"CONVERSATION_TOO_LONG"]')
  )
    return yield* Effect.fail(
      new Error("Cursor's pinned generated service changed."),
    )
  const modulePath = path.join(directory, "generated-wire.mjs")
  yield* fs.writeFileString(modulePath, source + CODEC_EXPORTS)
  yield* Effect.tryPromise(() => loadCursorSdkFromPack(modulePath))
  const loaded: unknown = yield* Effect.tryPromise(() => import(modulePath))
  if (!Predicate.hasProperty(loaded, "outerScriptedWire"))
    return yield* Effect.fail(
      new Error("Cursor's pinned generated codecs are absent."),
    )
  const wire = yield* Schema.decodeUnknownEffect(WireSchema)(
    loaded.outerScriptedWire,
  )
  return {
    ...wire,
    frame: (value: Schema.Json) => encodeEnvelope(0, wire.message(value)),
    streamRequestId: (bytes: Uint8Array) =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          createEnvelopeReadableStream(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes)
                controller.close()
              },
            }),
          ).getReader(),
        ),
        (reader) =>
          Effect.tryPromise(() => reader.read()).pipe(
            Effect.flatMap((frame) =>
              frame.done
                ? Effect.fail(new Error("Cursor supplied no stream request."))
                : Effect.try(() => wire.streamId(frame.value.data)),
            ),
          ),
        (reader) =>
          Effect.tryPromise(() => reader.cancel()).pipe(
            Effect.ensuring(Effect.sync(() => reader.releaseLock())),
            Effect.orDie,
          ),
      ),
  }
})

import { BrowserToolError } from "#browser/page"
import { Schema } from "effect"
import type { BrowserContext, CDPSession, Page } from "playwright-core"

const RECORDING_MAX_BYTES = 50 * 1024 * 1024
const RECORDING_FRAME_RATE = 30
const RECORDING_QUALITY = 90
const RECORDING_SCREENCAST = {
  format: "jpeg",
  quality: RECORDING_QUALITY,
  everyNthFrame: 1,
} as const

export type TabRecording = {
  readonly context: BrowserContext
  readonly encoder: Page
  readonly session: CDPSession
  readonly startedAt: number
  readonly framesInFlight: Set<Promise<void>>
}

type RecordedVideo = {
  readonly mimeType: string
  readonly bytes: Buffer
  readonly seconds: number
}

const ENCODER_SCRIPT = `(() => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let stopped = null;
  let sizeBytes = 0;
  let tooLarge = false;
  let frame = null;
  let idleTimer = null;
  const paint = () => {
    if (!frame) return;
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const width = frame.width * fit;
    const height = frame.height * fit;
    if (width < canvas.width || height < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  };
  const drop = () => {
    tooLarge = true;
    chunks.length = 0;
    clearInterval(idleTimer);
    frame?.close();
    frame = null;
    if (recorder.state !== "inactive") recorder.stop();
    for (const track of recorder.stream.getTracks()) track.stop();
  };
  window.__outerRecorder = {
    async frame(base64) {
      if (tooLarge) return false;
      const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(base64)], { type: "image/jpeg" }));
      if (tooLarge) { bitmap.close(); return false; }
      if (!recorder) {
        canvas.width = bitmap.width - (bitmap.width % 2);
        canvas.height = bitmap.height - (bitmap.height % 2);
        const mimeType = ["video/mp4;codecs=avc1.640033", "video/webm;codecs=vp9", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
        const bitsPerSecond = Math.min(50e6, Math.max(2.5e6, canvas.width * canvas.height * ${RECORDING_FRAME_RATE} * 0.05));
        recorder = new MediaRecorder(canvas.captureStream(${RECORDING_FRAME_RATE}), { mimeType, videoBitsPerSecond: bitsPerSecond });
        started = new Promise((resolve, reject) => {
          recorder.onstart = resolve;
          recorder.onerror = (event) => reject(event.error);
        });
        stopped = new Promise((resolve) => { recorder.onstop = resolve; });
        recorder.ondataavailable = (event) => {
          if (tooLarge || event.data.size === 0) return;
          sizeBytes += event.data.size;
          if (sizeBytes > ${RECORDING_MAX_BYTES}) return drop();
          chunks.push(event.data);
        };
        recorder.start(1000);
        idleTimer = setInterval(paint, 1000 / ${RECORDING_FRAME_RATE});
      }
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    async stop() {
      if (!recorder) return { mimeType: null, count: 0, bytes: 0, tooLarge };
      clearInterval(idleTimer);
      if (recorder.state !== "inactive") {
        paint();
        await new Promise((resolve) => setTimeout(resolve, ${Math.ceil((2 * 1000) / RECORDING_FRAME_RATE)}));
        recorder.stop();
      }
      await stopped;
      frame?.close();
      frame = null;
      return {
        mimeType: recorder.mimeType,
        count: chunks.length,
        bytes: chunks.reduce((total, chunk) => total + chunk.size, 0),
        tooLarge,
      };
    },
    async chunk(index) {
      return new Uint8Array(await chunks[index].arrayBuffer()).toBase64();
    },
  };
})()`

const RecorderStoppedSchema = Schema.Struct({
  mimeType: Schema.NullOr(Schema.String),
  count: Schema.Number,
  bytes: Schema.Number,
  tooLarge: Schema.Boolean,
})

const decodeAccepted = Schema.decodeUnknownSync(Schema.Boolean)
const decodeStopped = Schema.decodeUnknownSync(RecorderStoppedSchema)
const decodeChunk = Schema.decodeUnknownSync(Schema.String)

const sendFrame = async (encoder: Page, data: string) =>
  decodeAccepted(
    await encoder.evaluate(
      `window.__outerRecorder.frame(${JSON.stringify(data)})`,
    ),
  )

const viewportFrame = async (session: CDPSession) =>
  (
    await session.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: RECORDING_QUALITY,
    })
  ).data

export const startRecording = async (
  page: Page,
  openContext: () => Promise<BrowserContext>,
): Promise<TabRecording> => {
  const context = await openContext()
  let session: CDPSession | undefined
  try {
    const encoder = await context.newPage()
    await encoder.evaluate(ENCODER_SCRIPT)
    const opened = await page.context().newCDPSession(page)
    session = opened
    await sendFrame(encoder, await viewportFrame(opened))
    const framesInFlight = new Set<Promise<void>>()
    let pendingFrame: string | null = null
    const deliverPending = async () => {
      while (pendingFrame !== null) {
        const next = pendingFrame
        pendingFrame = null
        const accepted = await sendFrame(encoder, next).catch(() => true)
        if (!accepted) await opened.send("Page.stopScreencast").catch(() => {})
      }
    }
    opened.on("Page.screencastFrame", (frame) => {
      void opened
        .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
        .catch(() => {})
      const delivering = framesInFlight.size > 0
      pendingFrame = frame.data
      if (delivering) return
      const delivered: Promise<void> = deliverPending().finally(() =>
        framesInFlight.delete(delivered),
      )
      framesInFlight.add(delivered)
    })
    await opened.send("Page.startScreencast", RECORDING_SCREENCAST)
    return {
      context,
      encoder,
      session: opened,
      startedAt: Date.now(),
      framesInFlight,
    }
  } catch (cause) {
    await session?.detach().catch(() => {})
    await context.close().catch(() => {})
    throw cause
  }
}

export const discardRecording = async (recording: TabRecording) => {
  await recording.session.detach().catch(() => {})
  await recording.context.close().catch(() => {})
}

export const stopRecording = async (
  recording: TabRecording,
  finalFrame: boolean,
): Promise<RecordedVideo> => {
  try {
    await recording.session.send("Page.stopScreencast").catch(() => {})
    await Promise.all(recording.framesInFlight)
    if (finalFrame) {
      const data = await viewportFrame(recording.session).catch(() => undefined)
      if (data !== undefined)
        await sendFrame(recording.encoder, data).catch(() => true)
    }
    const stopped = decodeStopped(
      await recording.encoder.evaluate("window.__outerRecorder.stop()"),
    )
    if (stopped.tooLarge)
      throw new BrowserToolError({
        message: `The recording passed ${RECORDING_MAX_BYTES / 1024 / 1024} MiB and was dropped. Record a shorter stretch.`,
      })
    if (stopped.mimeType === null || stopped.bytes === 0)
      throw new BrowserToolError({
        message: "The recording captured no frames.",
      })
    const chunks: Array<Buffer> = []
    for (let index = 0; index < stopped.count; index += 1)
      chunks.push(
        Buffer.from(
          decodeChunk(
            await recording.encoder.evaluate(
              `window.__outerRecorder.chunk(${index})`,
            ),
          ),
          "base64",
        ),
      )
    const bytes = Buffer.concat(chunks)
    if (bytes.byteLength !== stopped.bytes)
      throw new BrowserToolError({
        message: "The recording could not be read whole from the browser.",
      })
    return {
      mimeType: stopped.mimeType.split(";")[0] ?? stopped.mimeType,
      bytes,
      seconds: Math.round((Date.now() - recording.startedAt) / 100) / 10,
    }
  } finally {
    await discardRecording(recording)
  }
}

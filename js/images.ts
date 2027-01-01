import {
  binding,
  cancelUnused,
  hasMethod,
  isBindingTarget,
  isBodyStream,
  isDisposable,
  isRecord,
  json,
  type Invocation,
} from './invocation.ts'

interface ImagesBinding {
  info?(stream: ReadableStream<Uint8Array>): Promise<unknown>
  input?(stream: ReadableStream<Uint8Array>): Transformer
}

interface Transformer {
  transform(step: ReturnType<typeof imageStep>): Transformer
  draw(image: Transformer, options: ReturnType<typeof drawOptions>): Transformer
  output(options: ReturnType<typeof outputOptions>): Promise<{
    contentType(): string
    image(): ReadableStream<Uint8Array>
  }>
}

function isImages(value: unknown): value is ImagesBinding {
  return isRecord(value) && (typeof value.info === 'function' || typeof value.input === 'function')
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function positiveU32(value: unknown): value is number {
  return positiveInteger(value) && value <= 0xffffffff
}

function isImageType(value: unknown): value is string {
  return typeof value === 'string' && /^image\/[a-z0-9.+-]+$/.test(value)
}

function imageInfo(value: unknown) {
  if (!isRecord(value) || !isImageType(value.format)) {
    throw new TypeError('Invalid image format')
  }
  const { format, fileSize, width, height } = value
  if (format === 'image/svg+xml') return { format }
  if (!positiveInteger(fileSize) || !positiveU32(width) || !positiveU32(height)) {
    throw new TypeError('Invalid image metadata')
  }
  return { format, file_size: fileSize, width, height }
}

const fits = new Set(['scale-down', 'contain', 'cover', 'crop', 'pad', 'squeeze'])
const gravities = new Set(['center', 'left', 'right', 'top', 'bottom', 'auto', 'face', 'entropy'])
const formats = new Set(['image/avif', 'image/webp', 'image/png', 'image/jpeg', 'image/gif'])
const composites = new Set(['over', 'in', 'atop', 'out', 'xor', 'lighter'])

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255
}

function imageBackground(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid image background')
  const { red, green, blue, alpha } = value
  if (!isByte(red) || !isByte(green) || !isByte(blue) || !isByte(alpha))
    throw new TypeError('Invalid image background')
  return `rgba(${red},${green},${blue},${alpha / 255})`
}

function imageStep(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid image transform')
  const { width, height, fit, rotate, gravity, flip, background, blur, sharpen } = value
  if (
    (width !== undefined && !positiveU32(width)) ||
    (height !== undefined && !positiveU32(height)) ||
    (fit !== undefined && (typeof fit !== 'string' || !fits.has(fit))) ||
    (gravity !== undefined && (typeof gravity !== 'string' || !gravities.has(gravity))) ||
    (flip !== undefined && flip !== 'h' && flip !== 'v' && flip !== 'hv') ||
    (blur !== undefined && (!isByte(blur) || blur > 250)) ||
    (sharpen !== undefined &&
      (typeof sharpen !== 'number' || !Number.isFinite(sharpen) || sharpen < 0 || sharpen > 10)) ||
    (rotate !== undefined && (typeof rotate !== 'number' || ![0, 90, 180, 270].includes(rotate)))
  ) {
    throw new TypeError('Invalid image transform')
  }
  return {
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(fit !== undefined && { fit }),
    ...(rotate !== undefined && { rotate }),
    ...(gravity !== undefined && { gravity }),
    ...(flip !== undefined && { flip }),
    ...(background !== undefined && { background: imageBackground(background) }),
    ...(blur !== undefined && { blur }),
    ...(sharpen !== undefined && { sharpen }),
  }
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1
}

function drawOptions(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid image placement')
  const { left, right, top, bottom, opacity, repeat, composite } = value
  if (
    (left !== undefined && right !== undefined) ||
    (top !== undefined && bottom !== undefined) ||
    (opacity !== undefined && !isFraction(opacity)) ||
    (repeat !== undefined && repeat !== 'both' && repeat !== 'x' && repeat !== 'y') ||
    (composite !== undefined && (typeof composite !== 'string' || !composites.has(composite)))
  ) {
    throw new TypeError('Invalid image placement')
  }
  const offsets: Record<string, number> = {}
  for (const [edge, pixels] of Object.entries({ left, right, top, bottom })) {
    if (pixels === undefined) continue
    if (
      typeof pixels !== 'number' ||
      !Number.isInteger(pixels) ||
      pixels < -2147483648 ||
      pixels > 2147483647
    )
      throw new TypeError('Invalid image offset')
    offsets[edge] = pixels
  }
  return {
    ...offsets,
    ...(opacity !== undefined && { opacity }),
    ...(repeat !== undefined && { repeat: repeat === 'both' ? true : repeat }),
    ...(composite !== undefined && { composite }),
  }
}

function composition(steps: unknown, ctx: Invocation, overlays: ReadableStream<Uint8Array>[]) {
  if (!Array.isArray(steps)) throw new TypeError('Invalid image operations')
  return steps.map((step: unknown) => {
    if (!isRecord(step)) throw new TypeError('Invalid image operation')
    if (step.op === 'transform') return { step: imageStep(step.step) }
    if (step.op !== 'draw' || !positiveU32(step.stream) || !Array.isArray(step.transforms))
      throw new TypeError('Invalid image overlay')
    const source = ctx.streams.take(step.stream)
    overlays.push(source)
    return {
      source,
      transforms: step.transforms.map(imageStep),
      options: drawOptions(step.options),
    }
  })
}

function outputOptions(args: Record<string, unknown>) {
  const { format, quality, anim } = args
  if (
    typeof format !== 'string' ||
    !formats.has(format) ||
    (quality !== undefined && (!positiveInteger(quality) || quality > 100)) ||
    (anim !== undefined && typeof anim !== 'boolean')
  ) {
    throw new TypeError('Invalid image output')
  }
  return {
    format,
    ...(quality !== undefined && { quality }),
    ...(anim !== undefined && { anim }),
  }
}

async function transformImage(
  images: ImagesBinding,
  source: ReadableStream<Uint8Array>,
  args: Record<string, unknown>,
  ctx: Invocation,
  commands?: ReturnType<typeof composition>,
) {
  if (typeof images.input !== 'function' || !Array.isArray(args.transforms)) {
    throw new TypeError('Invalid Images input')
  }
  const steps = commands ?? args.transforms.map((step: unknown) => ({ step: imageStep(step) }))
  const options = outputOptions(args)
  let pipeline = images.input(source)
  for (const command of steps) {
    if (command.step) pipeline = pipeline.transform(command.step)
    else {
      let overlay = images.input(command.source)
      for (const step of command.transforms) overlay = overlay.transform(step)
      pipeline = pipeline.draw(overlay, command.options)
    }
  }
  const result = await pipeline.output(options)
  const contentType = result.contentType()
  const stream = result.image()
  if (!(stream instanceof ReadableStream) || stream.locked)
    throw new TypeError('Invalid image output stream')
  if (!isImageType(contentType)) {
    void cancelUnused(stream)
    throw new TypeError('Invalid image content type')
  }
  return { content_type: contentType, body: ctx.streams.add(stream) }
}

export async function runImagesCall(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op !== 'images.info' && op !== 'images.transform' && op !== 'images.compose')
    throw new TypeError(`Unknown Images operation: ${op}`)
  if (!positiveU32(args.stream)) throw new TypeError('Invalid image stream')
  const source = ctx.streams.take(args.stream)
  const overlays: ReadableStream<Uint8Array>[] = []
  try {
    const commands =
      op === 'images.compose' ? composition(args.transforms, ctx, overlays) : undefined
    const images = binding(ctx.env, args.binding)
    if (!isImages(images)) throw new TypeError('Invalid Images binding')
    if (op !== 'images.info') {
      const result = await transformImage(images, source, args, ctx, commands)
      return json({ result, error: null })
    }
    if (typeof images.info !== 'function') throw new TypeError('Invalid Images binding')
    const result = imageInfo(await images.info(source))
    return json({ result, error: null })
  } catch (error) {
    void cancelUnused(source)
    for (const overlay of overlays) void cancelUnused(overlay)
    if (error instanceof DOMException) throw error
    if (isRecord(error) && positiveU32(error.code)) {
      return json({ result: null, error: { code: error.code } })
    }
    throw error
  }
}

function mediaDimension(value: unknown) {
  return positiveInteger(value) && value >= 10 && value <= 2000
}

function mediaTransform({ width, height, fit }: Record<string, unknown>) {
  if (
    (width !== undefined && !mediaDimension(width)) ||
    (height !== undefined && !mediaDimension(height)) ||
    (fit !== undefined && fit !== 'contain' && fit !== 'cover' && fit !== 'scale-down')
  )
    throw new TypeError('Invalid media dimensions or fit')
  if (width === undefined && height === undefined && fit === undefined) return undefined
  return {
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(fit !== undefined && { fit }),
  }
}

function mediaOutput(output: unknown, start: unknown) {
  if (
    !isRecord(output) ||
    typeof start !== 'number' ||
    !Number.isInteger(start) ||
    start < 0 ||
    start > 600
  )
    throw new TypeError('Invalid media output')
  const { mode, duration, audio, format, count } = output
  const time = `${start}s`
  const fields = Object.keys(output).length
  if (mode === 'frame' && fields === 2 && (format === 'jpg' || format === 'png'))
    return { mode, time, format }
  if (duration !== null && (!positiveInteger(duration) || duration > 60))
    throw new TypeError('Invalid media duration')
  const range = { time, ...(duration !== null && { duration: `${duration}s` }) }
  if (mode === 'video' && fields === 3 && typeof audio === 'boolean')
    return { mode, ...range, audio }
  if (mode === 'spritesheet' && fields === 3 && positiveU32(count))
    return { mode, ...range, imageCount: count }
  if (mode === 'audio' && fields === 2) return { mode, ...range, format: 'm4a' }
  throw new TypeError('Invalid media output')
}

export async function transformMedia(args: Record<string, unknown>, ctx: Invocation) {
  if (!positiveU32(args.stream)) throw new TypeError('Invalid media stream')
  const source = ctx.streams.take(args.stream)
  try {
    const media = binding(ctx.env, args.binding)
    if (!hasMethod(media, 'input')) throw new TypeError('Invalid Media binding')
    const resize = mediaTransform(args)
    const output = mediaOutput(args.output, args.time_sec)
    let pipeline = media.input(source)
    if (resize) {
      if (!hasMethod(pipeline, 'transform')) throw new TypeError('Invalid Media transformer')
      pipeline = pipeline.transform(resize)
    }
    if (!hasMethod(pipeline, 'output')) throw new TypeError('Invalid Media generator')
    const result = pipeline.output(output)
    if (!hasMethod(result, 'response')) throw new TypeError('Invalid Media result')
    const response = await result.response()
    if (!(response instanceof Response)) throw new TypeError('Invalid Media response')
    return await ctx.streams.encodeResponse(response)
  } catch (error) {
    void cancelUnused(source)
    if (error instanceof DOMException) throw error
    if (isRecord(error) && Number.isSafeInteger(error.code) && typeof error.message === 'string')
      return json({ code: error.code, message: error.message })
    throw error
  }
}

function videoQuery(input: unknown) {
  if (!isRecord(input) || Array.isArray(input)) throw new TypeError('Invalid Stream query')
  for (const [key, value] of Object.entries(input)) {
    if (key === 'limit' && positiveU32(value)) continue
    if (typeof value !== 'string') throw new TypeError('Invalid Stream query')
    if ((key === 'before' || key === 'after') && value.trim()) continue
    if (
      ((key === 'beforeComp' && input.before !== undefined) ||
        (key === 'afterComp' && input.after !== undefined)) &&
      ['eq', 'gt', 'gte', 'lt', 'lte'].includes(value)
    )
      continue
    throw new TypeError('Invalid Stream filter')
  }
  return input
}

async function withVideoHandle<T>(
  handle: unknown,
  run: (target: Record<string, unknown>) => Promise<T>,
) {
  const target: unknown = await handle
  if (!isBindingTarget(target)) throw new TypeError('Invalid Stream handle')
  try {
    return await run(target)
  } finally {
    if (isDisposable(target)) target[Symbol.dispose]()
  }
}

function captionLanguage(value: unknown, required: boolean) {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Invalid caption language')
  return value
}

function videoDownloads(op: string, video: Record<string, unknown>, kind: unknown) {
  return withVideoHandle(video.downloads, async (downloads) => {
    if (op === 'video.download.generate') {
      if (!hasMethod(downloads, 'generate')) throw new TypeError('Invalid Stream downloads')
      return json({ result: await downloads.generate(kind), error: null })
    }
    if (op === 'video.download.delete') {
      if (!hasMethod(downloads, 'delete')) throw new TypeError('Invalid Stream downloads')
      await downloads.delete(kind)
      return json({ result: true, error: null })
    }
    if (!hasMethod(downloads, 'get')) throw new TypeError('Invalid Stream downloads')
    return json({ result: await downloads.get(), error: null })
  })
}

function videoCaptions(
  op: string,
  video: Record<string, unknown>,
  language: string | undefined,
  stream: number | undefined,
  ctx: Invocation,
) {
  return withVideoHandle(video.captions, async (captions) => {
    if (stream !== undefined) {
      if (!hasMethod(captions, 'upload')) throw new TypeError('Invalid Stream captions')
      const input = ctx.streams.take(stream)
      try {
        return json({ result: await captions.upload(language, input), error: null })
      } finally {
        void cancelUnused(input)
      }
    }
    if (op === 'video.caption.generate') {
      if (!hasMethod(captions, 'generate')) throw new TypeError('Invalid Stream captions')
      return json({ result: await captions.generate(language), error: null })
    }
    if (op === 'video.caption.delete') {
      if (!hasMethod(captions, 'delete')) throw new TypeError('Invalid Stream captions')
      await captions.delete(language)
      return json({ result: true, error: null })
    }
    if (op === 'video.captions') {
      if (!hasMethod(captions, 'list')) throw new TypeError('Invalid Stream captions')
      const result = language === undefined ? await captions.list() : await captions.list(language)
      if (!Array.isArray(result)) throw new TypeError('Invalid caption list')
      return json({ result, error: null })
    }
    if (!hasMethod(captions, 'get')) throw new TypeError('Invalid Stream captions')
    const body = await captions.get(language)
    if (!isBodyStream(body)) throw new TypeError('Invalid WebVTT stream')
    return json({ result: ctx.streams.add(body), error: null })
  })
}

function videoPatch(patch: unknown) {
  if (!isRecord(patch) || Array.isArray(patch)) throw new TypeError('Invalid Stream update')
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'creator' && typeof value === 'string') continue
    if (key === 'thumbnailTimestampPct' && isFraction(value)) continue
    if (key === 'maxDurationSeconds' && (value === 0 || positiveU32(value))) continue
    if (key === 'requireSignedURLs' && typeof value === 'boolean') continue
    if (
      key === 'scheduledDeletion' &&
      (value === null || (typeof value === 'string' && value.trim()))
    )
      continue
    if (
      key === 'allowedOrigins' &&
      Array.isArray(value) &&
      value.every((origin) => typeof origin === 'string')
    )
      continue
    if (
      key === 'meta' &&
      isRecord(value) &&
      !Array.isArray(value) &&
      Object.values(value).every((item) => typeof item === 'string')
    )
      continue
    throw new TypeError('Invalid Stream update')
  }
  return patch
}

const watermarkPositions = new Set(['upperRight', 'upperLeft', 'lowerLeft', 'lowerRight', 'center'])

function watermarkOptions(args: Record<string, unknown>) {
  const options: Record<string, number | string> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key === 'binding' || key === 'stream') continue
    if (key === 'name' && typeof value === 'string') options.name = value
    else if (key === 'position' && typeof value === 'string' && watermarkPositions.has(value))
      options.position = value
    else if ((key === 'opacity' || key === 'padding' || key === 'scale') && isFraction(value))
      options[key] = value
    else throw new TypeError('Invalid Stream watermark options')
  }
  return options
}

function videoWatermarks(
  op: string,
  handle: unknown,
  args: Record<string, unknown>,
  ctx: Invocation,
) {
  return withVideoHandle(handle, async (watermarks) => {
    if (op === 'video.watermarks' && hasMethod(watermarks, 'list')) {
      const result = await watermarks.list()
      if (!Array.isArray(result)) throw new TypeError('Invalid Stream watermark list')
      return json({ result, error: null })
    }
    if (op === 'video.watermark.generate' && hasMethod(watermarks, 'generate')) {
      if (!positiveU32(args.stream)) throw new TypeError('Invalid watermark stream')
      const options = watermarkOptions(args)
      const input = ctx.streams.take(args.stream)
      try {
        return json({ result: await watermarks.generate(input, options), error: null })
      } finally {
        void cancelUnused(input)
      }
    }
    if (typeof args.id !== 'string' || !args.id.trim())
      throw new TypeError('Invalid Stream watermark id')
    if (op === 'video.watermark.get' && hasMethod(watermarks, 'get'))
      return json({ result: await watermarks.get(args.id), error: null })
    if (op === 'video.watermark.delete' && hasMethod(watermarks, 'delete')) {
      await watermarks.delete(args.id)
      return json({ result: true, error: null })
    }
    throw new TypeError('Invalid Stream watermark request')
  })
}

export async function runVideoCall(op: string, args: Record<string, unknown>, ctx: Invocation) {
  const library = binding(ctx.env, args.binding)
  if (!isBindingTarget(library)) throw new TypeError('Invalid Stream binding')
  try {
    if (op === 'video.watermarks' || op.startsWith('video.watermark.'))
      return await videoWatermarks(op, library.watermarks, args, ctx)
    if (op === 'video.list') {
      const query = videoQuery(args.query)
      return await withVideoHandle(library.videos, async (videos) => {
        if (!hasMethod(videos, 'list')) throw new TypeError('Invalid Stream videos')
        const result = await videos.list(query)
        if (!Array.isArray(result)) throw new TypeError('Invalid Stream list')
        return json({ result, error: null })
      })
    }
    if (typeof args.id !== 'string' || !args.id.trim())
      throw new TypeError('Invalid Stream video request')
    if (op === 'video.clip') {
      const { startTimeSeconds, endTimeSeconds } = args
      if (
        !hasMethod(library, 'clip') ||
        !(startTimeSeconds === 0 || positiveU32(startTimeSeconds)) ||
        !positiveU32(endTimeSeconds) ||
        startTimeSeconds >= endTimeSeconds
      )
        throw new TypeError('Invalid Stream clip')
      const result = await library.clip(args.id, { startTimeSeconds, endTimeSeconds })
      return json({ result, error: null })
    }
    if (!hasMethod(library, 'video')) throw new TypeError('Invalid Stream video request')
    if (op === 'video.update') {
      const patch = videoPatch(args.patch)
      return await withVideoHandle(library.video(args.id), async (video) => {
        if (!hasMethod(video, 'update')) throw new TypeError('Invalid Stream video')
        return json({ result: await video.update(patch), error: null })
      })
    }
    if (op === 'video.delete') {
      return await withVideoHandle(library.video(args.id), async (video) => {
        if (!hasMethod(video, 'delete')) throw new TypeError('Invalid Stream video')
        await video.delete()
        return json({ result: true, error: null })
      })
    }
    if (
      op === 'video.downloads' ||
      op === 'video.download.generate' ||
      op === 'video.download.delete'
    ) {
      const { kind } = args
      if (op !== 'video.downloads' && kind !== 'default' && kind !== 'audio')
        throw new TypeError('Invalid Stream download type')
      return await withVideoHandle(library.video(args.id), (video) =>
        videoDownloads(op, video, kind),
      )
    }
    const track = [
      'video.caption',
      'video.caption.upload',
      'video.caption.generate',
      'video.caption.delete',
    ].includes(op)
    if (!track && op !== 'video.details' && op !== 'video.captions')
      throw new TypeError('Invalid Stream video request')
    const language = captionLanguage(args.language, track)
    let stream: number | undefined
    if (op === 'video.caption.upload') {
      if (!positiveU32(args.stream)) throw new TypeError('Invalid caption stream')
      stream = args.stream
    }
    return await withVideoHandle(library.video(args.id), async (video) => {
      if (op !== 'video.details') return videoCaptions(op, video, language, stream, ctx)
      if (!hasMethod(video, 'details')) throw new TypeError('Invalid Stream video')
      return json({ result: await video.details(), error: null })
    })
  } catch (error) {
    if (
      !isRecord(error) ||
      typeof error.name !== 'string' ||
      typeof error.message !== 'string' ||
      !Number.isSafeInteger(error.code) ||
      !Number.isSafeInteger(error.statusCode)
    )
      throw error
    const { name, code, statusCode, message } = error
    return json({ result: null, error: { name, code, statusCode, message } })
  }
}

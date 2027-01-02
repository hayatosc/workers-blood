import {
  binding,
  bindingMethod,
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

function imageBackground(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid image background')
  const { red, green, blue, alpha } = value
  if (
    typeof red !== 'number' ||
    typeof green !== 'number' ||
    typeof blue !== 'number' ||
    typeof alpha !== 'number'
  )
    throw new TypeError('Invalid image background')
  return `rgba(${red},${green},${blue},${alpha / 255})`
}

function imageStep(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid image transform')
  const { width, height, fit, rotate, gravity, flip, background, blur, sharpen } = value
  if (
    (width !== undefined && typeof width !== 'number') ||
    (height !== undefined && typeof height !== 'number') ||
    (fit !== undefined && typeof fit !== 'string') ||
    (gravity !== undefined && typeof gravity !== 'string') ||
    (flip !== undefined && typeof flip !== 'string') ||
    (blur !== undefined && typeof blur !== 'number') ||
    (sharpen !== undefined && typeof sharpen !== 'number') ||
    (rotate !== undefined && typeof rotate !== 'number')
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

function drawOptions(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid image placement')
  const { left, right, top, bottom, opacity, repeat, composite } = value
  if (
    (opacity !== undefined && typeof opacity !== 'number') ||
    (repeat !== undefined && typeof repeat !== 'string') ||
    (composite !== undefined && typeof composite !== 'string')
  ) {
    throw new TypeError('Invalid image placement')
  }
  const offsets: Record<string, number> = {}
  for (const [edge, pixels] of Object.entries({ left, right, top, bottom })) {
    if (pixels === undefined) continue
    if (typeof pixels !== 'number') throw new TypeError('Invalid image offset')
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
    (quality !== undefined && typeof quality !== 'number') ||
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

export async function transformMedia(args: Record<string, unknown>, ctx: Invocation) {
  const { stream, transform, output } = args
  if (!positiveU32(stream)) throw new TypeError('Invalid media stream')
  const source = ctx.streams.take(stream)
  try {
    if (transform !== undefined && (!isRecord(transform) || Array.isArray(transform)))
      throw new TypeError('Invalid media transform')
    if (!isRecord(output) || typeof output.mode !== 'string' || typeof output.time !== 'string')
      throw new TypeError('Invalid media output')
    const media = binding(ctx.env, args.binding)
    let pipeline = bindingMethod(media, 'input')(source)
    if (transform !== undefined) pipeline = bindingMethod(pipeline, 'transform')(transform)
    const result = bindingMethod(pipeline, 'output')(output)
    const response = await bindingMethod(result, 'response')()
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

function videoOptions(value: unknown, kind: 'query' | 'update') {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError(`Invalid Stream ${kind}`)
  return value
}

async function videoAction(
  target: unknown,
  method: 'list' | 'get' | 'generate' | 'details' | 'update' | 'delete' | 'clip',
  ...args: unknown[]
) {
  const result = await bindingMethod(target, method)(...args)
  if (method === 'list' && !Array.isArray(result)) throw new TypeError('Invalid Stream list')
  return json({ result: method === 'delete' ? true : result, error: null })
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
  if (typeof value !== 'string') throw new TypeError('Invalid caption language')
  return value
}

function videoDownloads(op: string, video: Record<string, unknown>, kind: unknown) {
  return withVideoHandle(video.downloads, (downloads) => {
    if (op === 'video.download.generate') return videoAction(downloads, 'generate', kind)
    if (op === 'video.download.delete') return videoAction(downloads, 'delete', kind)
    return videoAction(downloads, 'get')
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
    if (op === 'video.caption.generate') return videoAction(captions, 'generate', language)
    if (op === 'video.caption.delete') return videoAction(captions, 'delete', language)
    if (op === 'video.captions') {
      return language === undefined
        ? videoAction(captions, 'list')
        : videoAction(captions, 'list', language)
    }
    const body = await bindingMethod(captions, 'get')(language)
    if (!isBodyStream(body)) throw new TypeError('Invalid WebVTT stream')
    return json({ result: ctx.streams.add(body), error: null })
  })
}

function videoWatermarks(
  op: string,
  handle: unknown,
  args: Record<string, unknown>,
  ctx: Invocation,
) {
  return withVideoHandle(handle, async (watermarks) => {
    if (op === 'video.watermarks') return videoAction(watermarks, 'list')
    if (op === 'video.watermark.generate') {
      const { binding: _, stream, ...options } = args
      if (!positiveU32(stream)) throw new TypeError('Invalid watermark stream')
      const generate = bindingMethod(watermarks, 'generate')
      const input = ctx.streams.take(stream)
      try {
        return json({ result: await generate(input, options), error: null })
      } finally {
        void cancelUnused(input)
      }
    }
    if (typeof args.id !== 'string') throw new TypeError('Invalid Stream watermark id')
    if (op === 'video.watermark.get') return videoAction(watermarks, 'get', args.id)
    if (op === 'video.watermark.delete') return videoAction(watermarks, 'delete', args.id)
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
      const query = videoOptions(args.query, 'query')
      return await withVideoHandle(library.videos, (videos) => videoAction(videos, 'list', query))
    }
    if (typeof args.id !== 'string') throw new TypeError('Invalid Stream video request')
    if (op === 'video.clip') {
      const { startTimeSeconds, endTimeSeconds } = args
      if (typeof startTimeSeconds !== 'number' || typeof endTimeSeconds !== 'number')
        throw new TypeError('Invalid Stream clip')
      return await videoAction(library, 'clip', args.id, { startTimeSeconds, endTimeSeconds })
    }
    const open = bindingMethod(library, 'video')
    if (op === 'video.update') {
      const patch = videoOptions(args.patch, 'update')
      return await withVideoHandle(open(args.id), (video) => videoAction(video, 'update', patch))
    }
    if (op === 'video.delete')
      return await withVideoHandle(open(args.id), (video) => videoAction(video, 'delete'))
    if (
      op === 'video.downloads' ||
      op === 'video.download.generate' ||
      op === 'video.download.delete'
    ) {
      const { kind } = args
      if (op !== 'video.downloads' && typeof kind !== 'string')
        throw new TypeError('Invalid Stream download type')
      return await withVideoHandle(open(args.id), (video) => videoDownloads(op, video, kind))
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
    return await withVideoHandle(open(args.id), (video) =>
      op === 'video.details'
        ? videoAction(video, 'details')
        : videoCaptions(op, video, language, stream, ctx),
    )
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

import { positiveInteger, isU32, positiveU32 } from './abi.ts'
import {
  binding,
  bindingMethod,
  cancelUnused,
  takeHostJson,
  hasMethod,
  isBindingTarget,
  isBodyStream,
  isDisposable,
  isRecord,
  json,
  type Invocation,
} from './invocation.ts'

type ImageStream = ReadableStream<Uint8Array>
type ImageSource = ReturnType<typeof imageSource>
type ImageInput = [ImageStream, { encoding: 'base64' }?]

interface ImagesBinding {
  input?(...args: ImageInput): Transformer
  text?(content: string, options: Record<string, unknown>): Transformer
}

interface Transformer {
  transform(step: ReturnType<typeof imageStep>): Transformer
  draw(image: Transformer, options: ReturnType<typeof drawOptions>): Transformer
  output(options: ReturnType<typeof outputOptions>): Promise<{
    contentType(): string
    image(): ImageStream
  }>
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

function imageOptions(value: unknown, numbers: string[], strings: string[]) {
  if (!isRecord(value)) throw new TypeError('Invalid image options')
  for (const [name, field] of Object.entries(value)) {
    if (numbers.includes(name) && typeof field === 'number') continue
    if (
      strings.includes(name) &&
      (typeof field === 'string' || (name === 'repeat' && field === true))
    )
      continue
    throw new TypeError('Invalid image option')
  }
  return value
}

function imageStep(value: unknown) {
  const step = imageOptions(
    value,
    ['width', 'height', 'rotate', 'blur', 'sharpen', 'background'],
    ['fit', 'gravity', 'flip'],
  )
  const rgba = step.background
  if (rgba === undefined) return step
  if (!isU32(rgba)) throw new TypeError('Invalid image background')
  const background = `rgba(${rgba >>> 24},${(rgba >>> 16) & 255},${(rgba >>> 8) & 255},${(rgba & 255) / 255})`
  return { ...step, background }
}

function drawOptions(value: unknown) {
  return imageOptions(value, ['left', 'right', 'top', 'bottom', 'opacity'], ['repeat', 'composite'])
}

function imageSource(
  { stream, text }: Record<string, unknown>,
  asText: boolean,
  ctx: Invocation,
  sources: ImageStream[],
) {
  if (asText) {
    if (
      stream !== undefined ||
      !isRecord(text) ||
      typeof text.content !== 'string' ||
      !isRecord(text.options) ||
      !isRecord(text.options.font) ||
      typeof text.options.font.url !== 'string'
    )
      throw new TypeError('Invalid image text')
    return { content: text.content, options: text.options }
  }
  if (text !== undefined || !positiveU32(stream)) throw new TypeError('Invalid image stream')
  const source = ctx.streams.take(stream)
  sources.push(source)
  return source
}

function imageInput(stream: ImageStream, encoding: unknown): ImageInput {
  if (encoding === undefined) return [stream]
  if (encoding !== 'base64') throw new TypeError('Invalid image encoding')
  return [stream, { encoding }]
}

function startImage(images: ImagesBinding, source: ImageSource, encoding?: unknown) {
  if (isBodyStream(source)) {
    if (typeof images.input !== 'function') throw new TypeError('Invalid Images input')
    return images.input(...imageInput(source, encoding))
  }
  if (typeof images.text !== 'function') throw new TypeError('Invalid Images text binding')
  return images.text(source.content, source.options)
}

function imageSteps(steps: unknown, compose: boolean, ctx: Invocation, sources: ImageStream[]) {
  if (!Array.isArray(steps)) throw new TypeError('Invalid image operations')
  return steps.map((step: unknown) => {
    if (!compose) return { step: imageStep(step) }
    if (!isRecord(step)) throw new TypeError('Invalid image operation')
    if (step.op === 'transform') return { step: imageStep(step.step) }
    if ((step.op !== 'draw' && step.op !== 'drawText') || !Array.isArray(step.transforms))
      throw new TypeError('Invalid image overlay')
    const source = imageSource(step, step.op === 'drawText', ctx, sources)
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
  source: ImageSource,
  args: Record<string, unknown>,
  ctx: Invocation,
  steps: ReturnType<typeof imageSteps>,
) {
  const options = outputOptions(args)
  let pipeline = startImage(images, source, args.encoding)
  for (const command of steps) {
    if (command.step) pipeline = pipeline.transform(command.step)
    else {
      let overlay = startImage(images, command.source)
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

function imagesBinding(args: Record<string, unknown>, ctx: Invocation) {
  const images = binding(ctx.env, args.binding)
  if (!isRecord(images)) throw new TypeError('Invalid Images binding')
  return images
}

async function hostedImage(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
  sources: ImageStream[],
  body?: Uint8Array,
) {
  const { id, options } = args
  if (op === 'images.upload' || op === 'images.list' || op === 'images.update') {
    if (!isRecord(options)) throw new TypeError('Invalid image options')
    if (op === 'images.upload') {
      const source = body?.length
        ? new Uint8Array(body).buffer
        : imageSource(args, false, ctx, sources)
      return bindingMethod(imagesBinding(args, ctx).hosted, 'upload')(source, options)
    }
    if (op === 'images.list') return bindingMethod(imagesBinding(args, ctx).hosted, 'list')(options)
  } else if (op !== 'images.details' && op !== 'images.bytes' && op !== 'images.delete') {
    throw new TypeError(`Unknown Images operation: ${op}`)
  }
  if (typeof id !== 'string') throw new TypeError('Invalid image ID')
  const ref = bindingMethod(imagesBinding(args, ctx).hosted, 'image')(id)
  return withMediaHandle(ref, async (image) => {
    if (op === 'images.details') return bindingMethod(image, 'details')()
    if (op === 'images.update') return bindingMethod(image, 'update')(options)
    if (op === 'images.delete') return bindingMethod(image, 'delete')()
    const data = await bindingMethod(image, 'bytes')()
    if (data === null) return null
    if (!isBodyStream(data)) throw new TypeError('Invalid hosted image bytes')
    return ctx.streams.add(data)
  })
}

export async function runImagesCall(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
  body?: Uint8Array,
): Promise<Uint8Array> {
  if (
    body?.length &&
    (op !== 'images.upload' || args.stream !== undefined || args.text !== undefined)
  )
    throw new TypeError('Unexpected image bytes')
  const sources: ImageStream[] = []
  try {
    if (
      op !== 'images.info' &&
      op !== 'images.transform' &&
      op !== 'images.compose' &&
      op !== 'images.text'
    ) {
      const result = takeHostJson(await hostedImage(op, args, ctx, sources, body))
      return json({ result, error: null })
    }
    const source = imageSource(args, op === 'images.text', ctx, sources)
    const steps =
      op === 'images.info'
        ? undefined
        : imageSteps(args.transforms, op === 'images.compose', ctx, sources)
    const images = imagesBinding(args, ctx)
    if (steps) {
      const result = await transformImage(images, source, args, ctx, steps)
      return json({ result, error: null })
    }
    if (!isBodyStream(source)) throw new TypeError('Invalid Images binding')
    const result = imageInfo(
      await bindingMethod(images, 'info')(...imageInput(source, args.encoding)),
    )
    return json({ result, error: null })
  } catch (error) {
    for (const source of sources) void cancelUnused(source)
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
    if (transform !== undefined && !isRecord(transform))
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
  if (!isRecord(value)) throw new TypeError(`Invalid Stream ${kind}`)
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

async function withMediaHandle<T>(
  handle: unknown,
  run: (target: Record<string, unknown>) => Promise<T>,
) {
  const target: unknown = await handle
  if (!isBindingTarget(target)) throw new TypeError('Invalid media handle')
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
  return withMediaHandle(video.downloads, (downloads) => {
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
  return withMediaHandle(video.captions, async (captions) => {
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
  return withMediaHandle(handle, async (watermarks) => {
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
      return await withMediaHandle(library.videos, (videos) => videoAction(videos, 'list', query))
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
      return await withMediaHandle(open(args.id), (video) => videoAction(video, 'update', patch))
    }
    if (op === 'video.delete')
      return await withMediaHandle(open(args.id), (video) => videoAction(video, 'delete'))
    if (
      op === 'video.downloads' ||
      op === 'video.download.generate' ||
      op === 'video.download.delete'
    ) {
      const { kind } = args
      if (op !== 'video.downloads' && typeof kind !== 'string')
        throw new TypeError('Invalid Stream download type')
      return await withMediaHandle(open(args.id), (video) => videoDownloads(op, video, kind))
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
    return await withMediaHandle(open(args.id), (video) =>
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

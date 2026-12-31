import { binding, isRecord, json, type Invocation } from './invocation.ts'

interface ImagesBinding {
  info?(stream: ReadableStream<Uint8Array>): Promise<unknown>
  input?(stream: ReadableStream<Uint8Array>): Transformer
}

interface Transformer {
  transform(step: ReturnType<typeof imageStep>): Transformer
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
const formats = new Set(['image/avif', 'image/webp', 'image/png', 'image/jpeg', 'image/gif'])

function imageStep(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid image transform')
  const { width, height, fit, rotate } = value
  if (
    (width !== undefined && !positiveU32(width)) ||
    (height !== undefined && !positiveU32(height)) ||
    (fit !== undefined && (typeof fit !== 'string' || !fits.has(fit))) ||
    (rotate !== undefined && (typeof rotate !== 'number' || ![0, 90, 180, 270].includes(rotate)))
  ) {
    throw new TypeError('Invalid image transform')
  }
  return {
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(fit !== undefined && { fit }),
    ...(rotate !== undefined && { rotate }),
  }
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
) {
  if (typeof images.input !== 'function' || !Array.isArray(args.transforms)) {
    throw new TypeError('Invalid Images input')
  }
  const steps = args.transforms.map(imageStep)
  const options = outputOptions(args)
  let pipeline = images.input(source)
  for (const step of steps) pipeline = pipeline.transform(step)
  const result = await pipeline.output(options)
  const contentType = result.contentType()
  const stream = result.image()
  if (!(stream instanceof ReadableStream) || stream.locked)
    throw new TypeError('Invalid image output stream')
  if (!isImageType(contentType)) {
    await stream.cancel().catch(() => undefined)
    throw new TypeError('Invalid image content type')
  }
  return { content_type: contentType, body: ctx.streams.add(stream) }
}

export async function runImagesCall(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op !== 'images.info' && op !== 'images.transform')
    throw new TypeError(`Unknown Images operation: ${op}`)
  if (!positiveU32(args.stream)) throw new TypeError('Invalid image stream')
  const source = ctx.streams.take(args.stream)
  try {
    const images = binding(ctx.env, args.binding)
    if (!isImages(images)) throw new TypeError('Invalid Images binding')
    if (op === 'images.transform') {
      const result = await transformImage(images, source, args, ctx)
      return json({ result, error: null })
    }
    if (typeof images.info !== 'function') throw new TypeError('Invalid Images binding')
    const result = imageInfo(await images.info(source))
    return json({ result, error: null })
  } catch (error) {
    if (!source.locked) await source.cancel().catch(() => undefined)
    if (error instanceof DOMException) throw error
    if (isRecord(error) && positiveU32(error.code)) {
      return json({ result: null, error: { code: error.code } })
    }
    throw error
  }
}

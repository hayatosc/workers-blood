import { binding, isRecord, json, type Invocation } from './invocation.ts'

interface ImagesBinding {
  info(stream: ReadableStream<Uint8Array>): Promise<unknown>
}

function isImages(value: unknown): value is ImagesBinding {
  return isRecord(value) && typeof value.info === 'function'
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function imageInfo(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.format !== 'string' ||
    !/^image\/[a-z0-9.+-]+$/.test(value.format)
  ) {
    throw new TypeError('Invalid image format')
  }
  const { format, fileSize, width, height } = value
  if (format === 'image/svg+xml') return { format }
  if (
    !positiveInteger(fileSize) ||
    !positiveInteger(width) ||
    !positiveInteger(height) ||
    width > 0xffffffff ||
    height > 0xffffffff
  ) {
    throw new TypeError('Invalid image metadata')
  }
  return { format, file_size: fileSize, width, height }
}

export async function runImagesCall(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op !== 'images.info') throw new TypeError(`Unknown Images operation: ${op}`)
  if (!positiveInteger(args.stream)) throw new TypeError('Invalid image stream')
  const source = ctx.streams.take(args.stream)
  try {
    const images = binding(ctx.env, args.binding)
    if (!isImages(images)) throw new TypeError('Invalid Images binding')
    const result = imageInfo(await images.info(source))
    return json({ result, error: null })
  } catch (error) {
    if (!source.locked) await source.cancel().catch(() => undefined)
    if (error instanceof DOMException) throw error
    if (isRecord(error) && positiveInteger(error.code) && error.code <= 0xffffffff) {
      return json({ result: null, error: { code: error.code } })
    }
    throw error
  }
}

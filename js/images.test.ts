import { describe, expect, it, vi } from 'vitest'
import { runImagesCall } from './images.ts'
import { Invocation, MissingBinding, json } from './invocation.ts'

type Inspect = (stream: ReadableStream<Uint8Array>) => Promise<unknown>

function upload(binding: unknown) {
  const ctx = new Invocation({ IMAGES: binding })
  const cancel = vi.fn<() => void>()
  const source = new ReadableStream<Uint8Array>({ cancel })
  const { id } = ctx.streams.add(source)
  const call = (op = 'images.info', args: Record<string, unknown> = {}) =>
    runImagesCall(op, { binding: 'IMAGES', stream: id, ...args }, ctx)
  return { ctx, id, source, cancel, call }
}

describe('Images binding', () => {
  it('forwards the original stream once and normalizes raster fields', async () => {
    const info = vi.fn<Inspect>(async (stream) => {
      await stream.cancel()
      return { format: 'image/png', fileSize: 800, width: 24, height: 36 }
    })
    const { call, source } = upload({ info })
    expect(await call()).toEqual(
      json({ result: { format: 'image/png', file_size: 800, width: 24, height: 36 }, error: null }),
    )
    expect(info).toHaveBeenCalledWith(source)
    await expect(call()).rejects.toThrow('Unknown stream')
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('retains the service code and cancels unconsumed input on failure', async () => {
    const info = vi.fn<Inspect>().mockRejectedValue({ code: 9412, message: 'invalid image' })
    const { call, cancel } = upload({ info })
    expect(await call()).toEqual(json({ result: null, error: { code: 9412 } }))
    expect(cancel).toHaveBeenCalledTimes(1)
    await expect(call()).rejects.toThrow('Unknown stream')
  })

  it('distinguishes a missing binding from service errors', async () => {
    const { call, cancel } = upload(undefined)
    await expect(call()).rejects.toBeInstanceOf(MissingBinding)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('propagates a DOM timeout without reinterpreting its numeric code', async () => {
    const timeout = new DOMException('timed out', 'TimeoutError')
    const { call, cancel } = upload({ info: vi.fn<Inspect>().mockRejectedValue(timeout) })
    await expect(call()).rejects.toBe(timeout)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed arguments before taking a valid handle', async () => {
    const info = vi.fn<Inspect>().mockResolvedValue({ format: 'image/svg+xml' })
    const { call } = upload({ info })
    await expect(call('images.unknown')).rejects.toThrow('Unknown Images operation')
    await Promise.all(
      [null, -1, 0, 1.5, '1'].map((stream) =>
        expect(call('images.info', { stream })).rejects.toThrow('Invalid image stream'),
      ),
    )
    expect(info).not.toHaveBeenCalled()
    expect(await call()).toEqual(json({ result: { format: 'image/svg+xml' }, error: null }))
  })

  const valid = { format: 'image/jpeg', fileSize: 123, width: 11, height: 22 }
  it.each([
    null,
    { format: 'image/webp' },
    { ...valid, format: 'image/' },
    { ...valid, width: 0 },
    { ...valid, height: 2 ** 32 },
    { ...valid, fileSize: 2 ** 53 },
    { ...valid, width: 1.5 },
  ])('rejects incomplete or out-of-range bitmap fields in %j', async (invalid) => {
    const { call, cancel } = upload({ info: vi.fn<Inspect>().mockResolvedValue(invalid) })
    await expect(call()).rejects.toThrow(TypeError)
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe('streamed image transforms', () => {
  const args = {
    transforms: [{ rotate: 90 }, { width: 320, fit: 'scale-down' }],
    format: 'image/webp',
  }

  it('chains returned handles in order and leaves the output unread', async () => {
    const cancel = vi.fn<() => void>()
    const stream = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
    const output = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'image/webp',
      image: () => stream,
    })
    const resize = vi.fn<(step: unknown) => unknown>(() => ({ output }))
    const rotate = vi.fn<(step: unknown) => unknown>(() => ({ transform: resize }))
    const input = vi.fn<(source: ReadableStream) => unknown>(() => ({ transform: rotate }))
    const { call, ctx, source } = upload({ input })
    const reply = await call('images.transform', { ...args, quality: 100, anim: false })
    expect(input).toHaveBeenCalledWith(source)
    expect(rotate).toHaveBeenCalledWith({ rotate: 90 })
    expect(resize).toHaveBeenCalledWith({ width: 320, fit: 'scale-down' })
    expect(output).toHaveBeenCalledWith({ format: 'image/webp', quality: 100, anim: false })
    expect(reply).toEqual(
      json({ result: { content_type: 'image/webp', body: { id: 2 } }, error: null }),
    )
    await expect(call('images.transform', args)).rejects.toThrow('Unknown stream')
    expect(ctx.streams.take(2)).toBe(stream)
    await stream.cancel()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('supports direct re-encoding and reports the actual output type', async () => {
    const stream = new Response(Uint8Array.of(0, 127, 255)).body
    const output = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'image/jpeg',
      image: () => stream,
    })
    const { call, ctx } = upload({ input: () => ({ output }) })
    expect(await call('images.transform', { transforms: [], format: 'image/avif' })).toEqual(
      json({ result: { content_type: 'image/jpeg', body: { id: 2 } }, error: null }),
    )
    expect(output).toHaveBeenCalledWith({ format: 'image/avif' })
    expect(await ctx.streams.run('stream.read', 2)).toEqual(Uint8Array.of(0, 127, 255))
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
  })

  it.each([
    { transforms: null },
    { transforms: [null] },
    { transforms: [{ width: 0 }] },
    { transforms: [{ width: 1 }, { height: 2 ** 32 }] },
    { transforms: [{ fit: 'stretch' }] },
    { transforms: [{ rotate: 45 }] },
    { format: 'text/html' },
    { quality: 0 },
    { quality: 101 },
    { anim: 'false' },
  ])('rejects %j before starting a transform', async (invalid) => {
    const input = vi.fn<() => void>()
    const { call, cancel } = upload({ input })
    await expect(call('images.transform', { ...args, ...invalid })).rejects.toThrow(TypeError)
    expect(input).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels the input when output fails and keeps the original service error', async () => {
    const output = vi.fn<() => Promise<unknown>>().mockRejectedValue({ code: 9413 })
    const { call, cancel } = upload({ input: () => ({ output }) })
    const reply = await call('images.transform', { transforms: [], format: 'image/png' })
    expect(reply).toEqual(json({ result: null, error: { code: 9413 } }))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('releases an unexpected output without registering a new handle', async () => {
    const cancel = vi.fn<() => void>()
    const stream = new ReadableStream<Uint8Array>({ cancel })
    const output = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'text/plain',
      image: () => stream,
    })
    const { call, ctx } = upload({ input: () => ({ output }) })
    await expect(call('images.transform', { transforms: [], format: 'image/png' })).rejects.toThrow(
      'Invalid image content type',
    )
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(() => ctx.streams.take(2)).toThrow('Unknown stream')
  })
})

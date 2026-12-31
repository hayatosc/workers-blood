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

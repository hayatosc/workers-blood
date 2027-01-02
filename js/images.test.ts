import { describe, expect, it, vi } from 'vitest'
import { runImagesCall, runVideoCall, transformMedia } from './images.ts'
import { Invocation, MissingBinding, decodePlainJson, json } from './invocation.ts'

type Inspect = (stream: ReadableStream<Uint8Array>) => Promise<unknown>

describe('Stream library', () => {
  it('keeps explicit empty update fields and disposes each scoped video after a write', async () => {
    const error = { name: 'NotFoundError', message: 'gone', code: 10003, statusCode: 404 }
    const dispose = vi.fn<() => void>()
    const update = vi.fn<(patch: unknown) => Promise<unknown>>().mockResolvedValue({ id: 'clip' })
    const remove = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error(error.message), error))
    const video = () => ({ update, delete: remove, [Symbol.dispose]: dispose })
    const ctx = new Invocation({ STREAM: { video } })
    const ref = { binding: 'STREAM', id: 'clip' }
    const patch = {
      creator: 'alice',
      meta: {},
      allowedOrigins: [],
      requireSignedURLs: false,
      maxDurationSeconds: 30,
      thumbnailTimestampPct: 0,
      scheduledDeletion: null,
    }
    expect(await runVideoCall('video.update', { ...ref, patch }, ctx)).toEqual(
      json({ result: { id: 'clip' }, error: null }),
    )
    expect(update).toHaveBeenCalledExactlyOnceWith(patch)
    expect(remove).not.toHaveBeenCalled()
    expect(await runVideoCall('video.delete', ref, ctx)).toEqual(
      json({ result: true, error: null }),
    )
    expect(decodePlainJson(await runVideoCall('video.delete', ref, ctx))).toEqual({
      result: null,
      error,
    })
    expect(remove).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledTimes(3)
  })

  it.each([undefined, null, []].map((patch) => ({ patch })))(
    'rejects malformed video changes before opening a video %#',
    async ({ patch }) => {
      const video = vi.fn<() => unknown>()
      const ctx = new Invocation({ STREAM: { video } })
      const args = { binding: 'STREAM', id: 'clip', patch }
      await expect(runVideoCall('video.update', args, ctx)).rejects.toThrow('Invalid Stream update')
      expect(video).not.toHaveBeenCalled()
    },
  )

  it('sends watermark options separately from the stream handle and releases failed uploads', async () => {
    const error = { name: 'QuotaReachedError', message: 'full', code: 10001, statusCode: 413 }
    const dispose = vi.fn<() => void>()
    const generate = vi
      .fn<(image: ReadableStream, options: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ id: 'logo' })
      .mockRejectedValueOnce(Object.assign(new Error(error.message), error))
    const watermarks = { generate, [Symbol.dispose]: dispose }
    const ctx = new Invocation({ STREAM: { watermarks } })
    const cancel = vi.fn<() => Promise<void>>(() => new Promise<void>(() => {}))
    const source = new ReadableStream<Uint8Array>({ cancel })
    const input = new Blob(['picture']).stream()
    const send = (image: ReadableStream<Uint8Array>, options: Record<string, unknown>) =>
      runVideoCall(
        'video.watermark.generate',
        {
          binding: 'STREAM',
          stream: ctx.streams.add(image).id,
          ...options,
        },
        ctx,
      )
    expect(await send(input, {})).toEqual(json({ result: { id: 'logo' }, error: null }))
    expect(generate).toHaveBeenCalledExactlyOnceWith(input, {})
    const options = { position: 'center', opacity: 0, scale: 1, padding: 0.25, name: '茶' }
    expect(decodePlainJson(await send(source, options))).toEqual({ result: null, error })
    expect(generate).toHaveBeenLastCalledWith(source, options)
    expect(cancel).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('forwards nanosecond bounds to a callable RPC target and disposes it', async () => {
    const dispose = vi.fn<() => void>()
    const list = vi.fn<(query: unknown) => Promise<unknown>>().mockResolvedValue([])
    const videos = Object.assign(vi.fn(), { list, [Symbol.dispose]: dispose })
    const ctx = new Invocation({ STREAM: { videos } })
    const query = {
      limit: 2,
      after: '2026-02-01T01:02:03.000000001Z',
      afterComp: 'gt',
      before: '2026-02-01T01:02:03.000000003Z',
      beforeComp: 'lte',
    }
    expect(await runVideoCall('video.list', { binding: 'STREAM', query }, ctx)).toEqual(
      json({ result: [], error: null }),
    )
    expect(list).toHaveBeenCalledExactlyOnceWith(query)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('releases the video handle on both typed and transport errors', async () => {
    const error = { name: 'RateLimitedError', message: 'slow down', code: 10007, statusCode: 429 }
    const dispose = vi.fn<() => void>()
    const details = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(Object.assign(new Error(error.message), error))
      .mockRejectedValueOnce(new Error('unavailable'))
    const video = vi.fn<(id: string) => unknown>(() => ({ details, [Symbol.dispose]: dispose }))
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one' }
    const reply = await runVideoCall('video.details', args, ctx)
    expect(decodePlainJson(reply)).toEqual({ result: null, error })
    await expect(runVideoCall('video.details', args, ctx)).rejects.toThrow('unavailable')
    expect(video).toHaveBeenCalledWith('one')
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('sends clip ranges in whole seconds and keeps structured errors from the binding', async () => {
    const error = { name: 'BadRequestError', code: 10001, statusCode: 400, message: 'too long' }
    const clip = vi.fn<(id: string, range: unknown) => Promise<unknown>>().mockRejectedValue(error)
    const ctx = new Invocation({ STREAM: { clip } })
    const args = { binding: 'STREAM', id: 'source' }
    const range = { startTimeSeconds: 0, endTimeSeconds: 45 }
    const reply = await runVideoCall('video.clip', { ...args, ...range }, ctx)
    expect(clip).toHaveBeenCalledExactlyOnceWith('source', range)
    expect(decodePlainJson(reply)).toEqual({ result: null, error })
  })

  it('keeps pending audio progress and releases download handles on service errors', async () => {
    const released: string[] = []
    const pending = { audio: { status: 'inprogress', percentComplete: 31.25 } }
    const problem = { name: 'NotFoundError', code: 10003, statusCode: 404, message: 'missing' }
    const generate = vi.fn<(kind: string) => Promise<unknown>>().mockResolvedValue(pending)
    const remove = vi.fn<(kind: string) => Promise<void>>().mockRejectedValue(problem)
    const downloads = {
      generate,
      delete: remove,
      [Symbol.dispose]: () => released.push('downloads'),
    }
    const video = () => ({ downloads, [Symbol.dispose]: () => released.push('video') })
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one', kind: 'audio' }
    const reply = await runVideoCall('video.download.generate', args, ctx)
    expect(decodePlainJson(reply)).toEqual({ result: pending, error: null })
    expect(generate).toHaveBeenCalledExactlyOnceWith('audio')
    const failure = await runVideoCall('video.download.delete', { ...args, kind: 'default' }, ctx)
    expect(decodePlainJson(failure)).toEqual({ result: null, error: problem })
    expect(remove).toHaveBeenCalledExactlyOnceWith('default')
    expect(released).toEqual(['downloads', 'video', 'downloads', 'video'])
  })

  it('transfers WebVTT without reading ahead and disposes nested handles in order', async () => {
    const released: string[] = []
    const pull = vi.fn<() => void>()
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const get = vi.fn<(tag: string) => Promise<unknown>>().mockResolvedValue(source)
    const captions = { get, [Symbol.dispose]: () => released.push('captions') }
    const video = () => ({ captions, [Symbol.dispose]: () => released.push('video') })
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one', language: 'pt-BR' }
    const result = await runVideoCall('video.caption', args, ctx)
    expect(decodePlainJson(result)).toEqual({ result: { id: 1 }, error: null })
    expect(get).toHaveBeenCalledExactlyOnceWith('pt-BR')
    expect(released).toEqual(['captions', 'video'])
    expect(pull).not.toHaveBeenCalled()
    await ctx.streams.take(1).cancel()
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('passes the original caption stream and disposes handles after an RPC failure', async () => {
    const released: string[] = []
    const problem = { name: 'BadRequestError', code: 400, message: 'bad cue', statusCode: 400 }
    const uploadCaption = vi
      .fn<(language: string, source: ReadableStream<Uint8Array>) => Promise<unknown>>()
      .mockRejectedValue(Object.assign(new Error(problem.message), problem))
    const captions = { upload: uploadCaption, [Symbol.dispose]: () => released.push('captions') }
    const video = () => ({ captions, [Symbol.dispose]: () => released.push('video') })
    const ctx = new Invocation({ STREAM: { video } })
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup'))
    const pull = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const { id: stream } = ctx.streams.add(source)
    const args = { binding: 'STREAM', id: 'one', language: 'pt-BR', stream }
    const reply = await runVideoCall('video.caption.upload', args, ctx)
    expect(decodePlainJson(reply)).toEqual({ result: null, error: problem })
    expect(uploadCaption).toHaveBeenCalledExactlyOnceWith('pt-BR', source)
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(released).toEqual(['captions', 'video'])
    expect(() => ctx.streams.take(stream)).toThrow('Unknown stream')
  })

  it('calls caption lists on their receiver and releases both handles on malformed results', async () => {
    const released: string[] = []
    const list = vi
      .fn<(language?: string) => Promise<unknown>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(null)
    const captions = { list, [Symbol.dispose]: () => released.push('captions') }
    const video = () => ({ captions, [Symbol.dispose]: () => released.push('video') })
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one' }
    expect(await runVideoCall('video.captions', args, ctx)).toEqual(
      json({ result: [], error: null }),
    )
    await expect(runVideoCall('video.captions', { ...args, language: 'ja' }, ctx)).rejects.toThrow(
      TypeError,
    )
    expect(list.mock.calls).toEqual([[], ['ja']])
    for (const receiver of list.mock.contexts) expect(receiver).toBe(captions)
    expect(released).toEqual(['captions', 'video', 'captions', 'video'])
  })

  it('keeps an unsubmitted watermark stream and disposes the unsupported target', async () => {
    const dispose = vi.fn<() => void>()
    const ctx = new Invocation({ STREAM: { watermarks: { [Symbol.dispose]: dispose } } })
    const source = new ReadableStream<Uint8Array>()
    const { id: stream } = ctx.streams.add(source)
    await expect(
      runVideoCall('video.watermark.generate', { binding: 'STREAM', stream }, ctx),
    ).rejects.toThrow(TypeError)
    expect(dispose).toHaveBeenCalledOnce()
    expect(ctx.streams.take(stream)).toBe(source)
    await source.cancel()
  })

  it('keeps the caption stream available if the upload method is unavailable', async () => {
    const video = vi.fn<() => unknown>(() => ({ captions: {} }))
    const ctx = new Invocation({ STREAM: { video } })
    const source = new ReadableStream<Uint8Array>()
    const { id: stream } = ctx.streams.add(source)
    const args = { binding: 'STREAM', id: 'one', language: 'ja', stream }
    await expect(runVideoCall('video.caption.upload', args, ctx)).rejects.toThrow(
      'Invalid Stream captions',
    )
    expect(ctx.streams.take(stream)).toBe(source)
    await source.cancel()
  })
})

function upload(binding: unknown) {
  const ctx = new Invocation({ IMAGES: binding })
  const cancel = vi.fn<() => void>()
  const source = new ReadableStream<Uint8Array>({ cancel })
  const { id } = ctx.streams.add(source)
  const call = (op = 'images.info', args: Record<string, unknown> = {}) =>
    runImagesCall(op, { binding: 'IMAGES', stream: id, ...args }, ctx)
  return { ctx, id, source, cancel, call }
}

function media(binding: unknown) {
  const ctx = new Invocation({ MEDIA: binding })
  const cancel = vi.fn<() => void>()
  const source = new ReadableStream<Uint8Array>({ cancel })
  ctx.streams.add(source)
  return { ctx, source, cancel }
}

describe('Media binding', () => {
  const args = {
    stream: 1,
    binding: 'MEDIA',
    transform: { width: 10, height: 2000, fit: 'scale-down' },
    output: { mode: 'frame', format: 'png', time: '600s' },
  }

  it('passes the original stream once and returns a fresh unread response handle', async () => {
    const pull = vi.fn<() => void>()
    const stream = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 })
    const response = vi.fn<() => Promise<Response>>().mockResolvedValue(new Response(stream))
    const output = vi.fn<(options: unknown) => unknown>(() => ({ response }))
    const transform = vi.fn<(options: unknown) => unknown>(() => ({ output }))
    const input = vi.fn<(body: ReadableStream) => unknown>(() => ({ transform }))
    const { ctx, source } = media({ input })
    await transformMedia(args, ctx)
    expect(input).toHaveBeenCalledExactlyOnceWith(source)
    expect(transform).toHaveBeenCalledExactlyOnceWith({
      width: 10,
      height: 2000,
      fit: 'scale-down',
    })
    expect(output).toHaveBeenCalledExactlyOnceWith({ mode: 'frame', format: 'png', time: '600s' })
    expect(response).toHaveBeenCalledOnce()
    expect(pull).not.toHaveBeenCalled()
    await expect(transformMedia(args, ctx)).rejects.toThrow('Unknown stream')
    expect(ctx.streams.take(2)).toBe(stream)
    await stream.cancel()
    await source.cancel()
  })

  it.each(['input', 'transform', 'output', 'response'])(
    'preserves service errors from %s',
    async (stage) => {
      const error = { code: 9102, message: 'Unsupported video' }
      const check = (method: string) => {
        if (method === stage) throw Object.assign(new Error(error.message), { code: error.code })
      }
      const response = () => check('response')
      const output = () => {
        check('output')
        return { response }
      }
      const transform = () => {
        check('transform')
        return { output }
      }
      const input = () => {
        check('input')
        return { transform }
      }
      const { ctx, cancel } = media({ input })
      expect(await transformMedia(args, ctx)).toEqual(json(error))
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
    },
  )

  it.each([{ transform: [] }, { output: null }, { output: { mode: 'frame' } }])(
    'releases the source before calling the binding on malformed media options %j',
    async (invalid) => {
      const input = vi.fn<() => unknown>()
      const { ctx, cancel } = media({ input })
      await expect(transformMedia({ ...args, ...invalid }, ctx)).rejects.toThrow(TypeError)
      expect(input).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it('keeps deadlines and missing bindings distinct from media errors', async () => {
    const timeout = new DOMException('expired', 'TimeoutError')
    const slow = media({
      input: () => {
        throw timeout
      },
    })
    await expect(transformMedia(args, slow.ctx)).rejects.toBe(timeout)
    expect(slow.cancel).toHaveBeenCalledOnce()
    const missing = media(undefined)
    await expect(transformMedia(args, missing.ctx)).rejects.toBeInstanceOf(MissingBinding)
    expect(missing.cancel).toHaveBeenCalledOnce()
  })
})

describe('hosted images', () => {
  const args = { binding: 'IMAGES', id: 'folder/tea' }

  it('copies exactly the supplied Wasm view before an upload can suspend', async () => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const data = new Uint8Array(memory.buffer, 16, 3)
    data.set([0, 255, 42])
    const save = vi.fn<(image: ArrayBuffer, options: unknown) => Promise<object>>(async (image) => {
      await Promise.resolve()
      return { bytes: [...new Uint8Array(image)] }
    })
    const ctx = new Invocation({ IMAGES: { hosted: { upload: save } } })
    const input = { binding: 'IMAGES', options: { id: 'tea' } }
    const pending = runImagesCall('images.upload', input, ctx, data)
    data.fill(1)
    memory.grow(1)
    expect(await pending).toEqual(json({ result: { bytes: [0, 255, 42] }, error: null }))
    expect(save).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(0, 255, 42).buffer, input.options)
  })

  it('rejects simultaneous upload sources without consuming the stream', async () => {
    const { ctx, source, id } = upload({})
    const input = { binding: 'IMAGES', stream: id, options: {} }
    await expect(runImagesCall('images.upload', input, ctx, Uint8Array.of(1))).rejects.toThrow(
      TypeError,
    )
    expect(ctx.streams.take(id)).toBe(source)
    await source.cancel()
  })

  it('checks options before consuming the stream and cancels a rejected upload once', async () => {
    const save = vi.fn<Inspect>().mockRejectedValue({ code: 9403 })
    const { call, source, cancel } = upload({ hosted: { upload: save } })
    await expect(call('images.upload', { options: [] })).rejects.toThrow(TypeError)
    const options = { id: args.id, encoding: 'base64', requireSignedURLs: false }
    expect(await call('images.upload', { options })).toEqual(
      json({ result: null, error: { code: 9403 } }),
    )
    expect(save).toHaveBeenCalledExactlyOnceWith(source, options)
    expect(cancel).toHaveBeenCalledOnce()
    await expect(call('images.upload', { options })).rejects.toThrow('Unknown stream')
  })

  it('keeps an explicit false delete result and releases the image even on update failure', async () => {
    const release = vi.fn<() => void>()
    const update = vi.fn<(options: unknown) => Promise<void>>().mockRejectedValue({ code: 9404 })
    const image = () => ({ update, delete: () => false, [Symbol.dispose]: release })
    const ctx = new Invocation({ IMAGES: { hosted: { image } } })
    const options = { metadata: {}, requireSignedURLs: false }
    expect(await runImagesCall('images.update', { ...args, options }, ctx)).toEqual(
      json({ result: null, error: { code: 9404 } }),
    )
    expect(update).toHaveBeenCalledExactlyOnceWith(options)
    expect(await runImagesCall('images.delete', args, ctx)).toEqual(
      json({ result: false, error: null }),
    )
    expect(release).toHaveBeenCalledTimes(2)
  })

  it('releases the image reference and the returned metadata exactly once', async () => {
    const release = vi.fn<() => void>()
    const close = vi.fn<() => void>()
    const details = () => ({ id: args.id, creator: undefined, [Symbol.dispose]: release })
    const image = vi.fn<() => object>(() => ({ details, [Symbol.dispose]: close }))
    const ctx = new Invocation({ IMAGES: { hosted: { image } } })
    expect(await runImagesCall('images.details', args, ctx)).toEqual(
      json({ result: { id: args.id }, error: null }),
    )
    expect(image).toHaveBeenCalledExactlyOnceWith(args.id)
    expect(close).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })

  it('releases a page even when its metadata cannot be represented as JSON', async () => {
    const release = vi.fn<() => void>()
    const list = () => ({ images: [{ meta: { price: Infinity } }], [Symbol.dispose]: release })
    const ctx = new Invocation({ IMAGES: { hosted: { list } } })
    await expect(runImagesCall('images.list', { ...args, options: {} }, ctx)).rejects.toThrow(
      TypeError,
    )
    expect(release).toHaveBeenCalledOnce()
  })

  it('distinguishes a missing original from a service failure and rejects invalid streams', async () => {
    const release = vi.fn<() => void>()
    const bytes = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce({ code: 9412 })
      .mockResolvedValueOnce({})
    const image = () => ({ bytes, [Symbol.dispose]: release })
    const ctx = new Invocation({ IMAGES: { hosted: { image } } })
    const original = () => runImagesCall('images.bytes', args, ctx)
    expect(await original()).toEqual(json({ result: null, error: null }))
    expect(await original()).toEqual(json({ result: null, error: { code: 9412 } }))
    await expect(original()).rejects.toThrow(TypeError)
    expect(release).toHaveBeenCalledTimes(3)
  })
})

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

  it('releases invalid encoded input without calling Images', async () => {
    const info = vi.fn<Inspect>()
    const { call, cancel } = upload({ info })
    await expect(call('images.info', { encoding: 'hex' })).rejects.toThrow('Invalid image encoding')
    expect(info).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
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

describe('Images text input', () => {
  const text = { content: '緑茶', options: { font: { url: 'https://assets.example/tea.woff2' } } }

  it('keeps unrelated streams available and refuses mixed text and byte sources', async () => {
    const render = vi.fn<() => unknown>()
    const { ctx, id, source, call } = upload({ text: render })
    await expect(
      call('images.text', { text, transforms: [], format: 'image/png' }),
    ).rejects.toThrow(TypeError)
    expect(render).not.toHaveBeenCalled()
    expect(ctx.streams.take(id)).toBe(source)
    await source.cancel()
  })

  it('cancels a base image and previous layers if text rendering fails', async () => {
    const render = vi.fn<() => never>(() => {
      throw Object.assign(new Error('Invalid font'), { code: 9412 })
    })
    const input = vi.fn<() => unknown>().mockReturnValue({ draw: () => ({}) })
    const { call, ctx, cancel } = upload({ input, text: render })
    const release = vi.fn<() => void>()
    const { id: stream } = ctx.streams.add(new ReadableStream({ cancel: release }))
    const transforms = [
      { op: 'draw', stream, transforms: [], options: {} },
      { op: 'drawText', text, transforms: [], options: {} },
    ]
    expect(await call('images.compose', { transforms, format: 'image/png' })).toEqual(
      json({ result: null, error: { code: 9412 } }),
    )
    expect(render).toHaveBeenCalledExactlyOnceWith(text.content, text.options)
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })
})

describe('composed images', () => {
  it('moves each source once and chains draw handles across layers', async () => {
    const stream = new Response(Uint8Array.of(200, 0, 1)).body
    const output = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'image/avif',
      image: () => stream,
    })
    const last = vi.fn<(layer: unknown, options: unknown) => unknown>(() => ({ output }))
    const first = vi.fn<(layer: unknown, options: unknown) => unknown>(() => ({ draw: last }))
    const logo = { name: 'logo' }
    const pattern = { name: 'pattern' }
    const input = vi
      .fn<(stream: ReadableStream) => unknown>()
      .mockReturnValueOnce({ draw: first })
      .mockReturnValueOnce(pattern)
      .mockReturnValueOnce(logo)
    const { call, source, ctx } = upload({ input })
    const tile = new ReadableStream<Uint8Array>()
    const mark = new ReadableStream<Uint8Array>()
    const { id: a } = ctx.streams.add(tile)
    const { id: b } = ctx.streams.add(mark)
    const reply = await call('images.compose', {
      transforms: [
        { op: 'draw', stream: a, transforms: [], options: { repeat: true, opacity: 0 } },
        {
          op: 'draw',
          stream: b,
          transforms: [],
          options: { left: 0, top: -1, repeat: 'y', composite: 'xor' },
        },
      ],
      format: 'image/avif',
    })
    expect(input.mock.calls.map(([s]) => s)).toEqual([source, tile, mark])
    expect(first).toHaveBeenCalledExactlyOnceWith(pattern, { repeat: true, opacity: 0 })
    expect(last).toHaveBeenCalledExactlyOnceWith(logo, {
      left: 0,
      top: -1,
      repeat: 'y',
      composite: 'xor',
    })
    expect(reply).toEqual(
      json({ result: { content_type: 'image/avif', body: { id: 4 } }, error: null }),
    )
    for (const id of [1, a, b]) expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    expect(ctx.streams.take(4)).toBe(stream)
  })

  it('rejects a reused source and cancels earlier layers without consuming unrelated streams', async () => {
    const input = vi.fn<() => unknown>()
    const { call, ctx, id, cancel } = upload({ input })
    const release = vi.fn<() => void>()
    const layer = ctx.streams.add(new ReadableStream({ cancel: release }))
    const other = new ReadableStream<Uint8Array>()
    const unused = ctx.streams.add(other)
    await expect(
      call('images.compose', {
        transforms: [layer.id, id].map((stream) => ({
          op: 'draw',
          stream,
          transforms: [],
          options: {},
        })),
        format: 'image/png',
      }),
    ).rejects.toThrow('Unknown stream')
    expect(input).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(ctx.streams.take(unused.id)).toBe(other)
  })

  it('releases all supplied streams when drawing fails and preserves the service code', async () => {
    const draw = vi.fn<() => never>(() => {
      throw Object.assign(new Error('draw failed'), { code: 9413 })
    })
    const { call, ctx, cancel } = upload({ input: () => ({ draw }) })
    const release = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'))
    const transforms = Array.from({ length: 2 }, () => ({
      op: 'draw',
      stream: ctx.streams.add(new ReadableStream({ cancel: release })).id,
      transforms: [],
      options: {},
    }))
    expect(await call('images.compose', { transforms, format: 'image/png' })).toEqual(
      json({ result: null, error: { code: 9413 } }),
    )
    expect(draw).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledTimes(2)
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

  it.each([0, 128, 255])(
    'unpacks RGBA with alpha byte %i and preserves explicit zero filters',
    async (alpha) => {
      const output = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
        contentType: () => 'image/png',
        image: () => new ReadableStream(),
      })
      const transform = vi.fn<(step: unknown) => unknown>(() => ({ output }))
      const input = vi.fn<() => unknown>(() => ({ transform }))
      const { call, ctx } = upload({ input })
      const step = { gravity: 'auto', flip: 'hv', rotate: 0, blur: 250, sharpen: 0 }
      await call('images.transform', {
        format: 'image/png',
        transforms: [{ ...step, background: 0x0053ff00 + alpha }],
      })
      expect(transform).toHaveBeenCalledExactlyOnceWith({
        ...step,
        background: `rgba(0,83,255,${alpha / 255})`,
      })
      await ctx.streams.run('stream.cancel', 2)
    },
  )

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
    { transforms: [{ sharpen: null }] },
    { transforms: [{ width: '32' }] },
    { transforms: [{ fit: 1 }] },
    { transforms: [{ background: 0x100000000 }] },
    { transforms: [{ background: -1 }] },
    { transforms: [{ background: { red: 1, green: 2, blue: 3 } }] },
    { anim: 'false' },
  ])('rejects malformed transform input %j before starting', async (invalid) => {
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

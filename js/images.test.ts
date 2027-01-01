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

  it.each(
    [
      undefined,
      null,
      [],
      { id: 'other' },
      { creator: true },
      { allowedOrigins: [null] },
      { requireSignedURLs: 'false' },
      { meta: { a: 1 } },
      { meta: [] },
      { scheduledDeletion: '' },
      { maxDurationSeconds: 1.1 },
      { thumbnailTimestampPct: 1.1 },
    ].map((patch) => ({ patch })),
  )('rejects malformed video changes before opening a video %#', async ({ patch }) => {
    const video = vi.fn<() => unknown>()
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'clip', patch }
    await expect(runVideoCall('video.update', args, ctx)).rejects.toThrow('Invalid Stream update')
    expect(video).not.toHaveBeenCalled()
  })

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

  it.each([
    { name: 1 },
    { opacity: Number.NaN },
    { scale: 1.1 },
    { padding: -0.1 },
    { position: 'bottom' },
    { url: 'invalid' },
  ])('rejects invalid watermark options before taking the stream %#', async (options) => {
    const generate = vi.fn<() => Promise<unknown>>()
    const ctx = new Invocation({ STREAM: { watermarks: { generate } } })
    const input = new Blob(['picture']).stream()
    const { id: stream } = ctx.streams.add(input)
    const args = { binding: 'STREAM', stream, ...options }
    await expect(runVideoCall('video.watermark.generate', args, ctx)).rejects.toThrow(TypeError)
    expect(generate).not.toHaveBeenCalled()
    expect(ctx.streams.take(stream)).toBe(input)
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

  it.each([
    { query: [] },
    { query: { limit: 0 } },
    { query: { afterComp: 'gte' } },
    { query: { before: 'time', beforeComp: '==' } },
    { query: { extra: true } },
  ])('rejects malformed video filters before listing videos %#', async ({ query }) => {
    const list = vi.fn<() => Promise<unknown>>()
    const ctx = new Invocation({ STREAM: { videos: { list } } })
    await expect(runVideoCall('video.list', { binding: 'STREAM', query }, ctx)).rejects.toThrow(
      /Invalid Stream/,
    )
    expect(list).not.toHaveBeenCalled()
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
    const invalid = [
      [1, 1],
      [4, 1],
      [-1, 1],
      [0, 1.5],
      [0, Infinity],
      [0, 2 ** 32],
    ]
    await Promise.all(
      invalid.map(([startTimeSeconds, endTimeSeconds]) =>
        expect(
          runVideoCall('video.clip', { ...args, startTimeSeconds, endTimeSeconds }, ctx),
        ).rejects.toThrow('Invalid Stream clip'),
      ),
    )
    expect(clip).not.toHaveBeenCalled()
    const range = { startTimeSeconds: 0, endTimeSeconds: 45 }
    const reply = await runVideoCall('video.clip', { ...args, ...range }, ctx)
    expect(clip).toHaveBeenCalledExactlyOnceWith('source', range)
    expect(decodePlainJson(reply)).toEqual({ result: null, error })
  })

  it.each(['generate', 'delete'])('validates the download type before %s', async (action) => {
    const video = vi.fn<() => unknown>()
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one' }
    await Promise.all(
      [undefined, 'video', 'mp4', '', 0].map((kind) =>
        expect(runVideoCall(`video.download.${action}`, { ...args, kind }, ctx)).rejects.toThrow(
          'Invalid Stream download type',
        ),
      ),
    )
    expect(video).not.toHaveBeenCalled()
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

  it('rejects blank language tags before opening a video', async () => {
    const video = vi.fn<() => unknown>()
    const ctx = new Invocation({ STREAM: { video } })
    const args = { binding: 'STREAM', id: 'one', language: ' ' }
    await expect(runVideoCall('video.caption', args, ctx)).rejects.toThrow(
      'Invalid caption language',
    )
    await expect(runVideoCall('video.captions', args, ctx)).rejects.toThrow(
      'Invalid caption language',
    )
    await Promise.all(
      ['upload', 'generate', 'delete'].map((action) =>
        expect(runVideoCall(`video.caption.${action}`, args, ctx)).rejects.toThrow(
          'Invalid caption language',
        ),
      ),
    )
    expect(video).not.toHaveBeenCalled()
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
    time_sec: 600,
    width: 10,
    height: 2000,
    fit: 'scale-down',
    output: { mode: 'frame', format: 'png' },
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

  it.each([
    { width: 9 },
    { height: 2001 },
    { fit: 'pad' },
    { time_sec: -1 },
    { time_sec: 601 },
    { output: { mode: 'video', audio: false, duration: 0 } },
    { output: { mode: 'audio', duration: 61 } },
    { output: { mode: 'frame', format: 'webp' } },
    { output: { mode: 'frame', format: 'jpg', duration: 5 } },
    { output: { mode: 'spritesheet', count: 0, duration: 20 } },
    { output: { mode: 'audio', audio: false, duration: 30 } },
  ])('rejects invalid media settings before calling input %#', async (invalid) => {
    const input = vi.fn<() => void>()
    const { ctx, cancel } = media({ input })
    await expect(transformMedia({ ...args, ...invalid }, ctx)).rejects.toThrow(TypeError)
    expect(input).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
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
        { op: 'draw', stream: a, transforms: [], options: { repeat: 'both', opacity: 0 } },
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

  it.each([
    { left: 0, right: 0 },
    { top: 1, bottom: 2 },
    { left: 1.5 },
    { bottom: 2147483648 },
    { opacity: NaN },
    { opacity: -0.1 },
    { opacity: 1.1 },
    { repeat: 'xy' },
    { composite: 'unknown' },
  ])('rejects invalid draw options %j before calling the binding', async (options) => {
    const input = vi.fn<() => unknown>()
    const { call, ctx, cancel } = upload({ input })
    const release = vi.fn<() => void>()
    const { id } = ctx.streams.add(new ReadableStream({ cancel: release }))
    await expect(
      call('images.compose', {
        transforms: [{ op: 'draw', stream: id, transforms: [], options }],
        format: 'image/png',
      }),
    ).rejects.toThrow(TypeError)
    expect(input).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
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
    'passes alpha byte %i as a CSS fraction and preserves explicit zero filters',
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
        transforms: [{ ...step, background: { red: 0, green: 83, blue: 255, alpha } }],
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
    { transforms: [{ width: 0 }] },
    { transforms: [{ width: 1 }, { height: 2 ** 32 }] },
    { transforms: [{ fit: 'stretch' }] },
    { transforms: [{ rotate: 45 }] },
    { transforms: [{ gravity: 'middle' }] },
    { transforms: [{ flip: 'vh' }] },
    { transforms: [{ blur: -1 }] },
    { transforms: [{ blur: 0.5 }] },
    { transforms: [{ blur: 251 }] },
    { transforms: [{ sharpen: Number.NaN }] },
    { transforms: [{ sharpen: 10.1 }] },
    { transforms: [{ background: { red: 1, green: 2, blue: 3, alpha: 256 } }] },
    { transforms: [{ background: { red: 1, green: 2, blue: 3 } }] },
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

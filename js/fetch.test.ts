import {
  deflateRawSync,
  deflateSync,
  gzipSync,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeRequest, decodeResponse, encodeRequest, encodeResponse } from './abi.ts'
import { runFetchCall, runHonoCall } from './fetch.ts'
import { binding, Invocation, json, MissingBinding, Streams } from './invocation.ts'
import { WebSocketClients, webSocketMessageFrame } from './websocket.ts'

const empty = new Uint8Array()

function multipartFile(body: { id: number }, size: number, filename = 'part.bin', mime_type = '') {
  return { name: 'file', value: { kind: 'file', body, size, filename, mime_type } }
}
async function sendMultipart(
  ctx: Invocation,
  entries: unknown[],
  fetch: (request: Request) => Promise<Response>,
) {
  const { id: target } = ctx.save({ fetch })
  const req = await encodeRequest(
    new Request('https://files.example/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'Content-Length': '420',
        'X-Client': 'Blood',
      },
    }),
  )
  return runFetchCall(
    'fetch.stream',
    { target, redirect: 'manual', stream: 0, form: { entries } },
    req,
    ctx,
  )
}

describe('multipart fetch', () => {
  it('normalizes newlines, escapes field names and filenames and sends a fresh boundary', async () => {
    const ctx = new Invocation({})
    const body = ctx.streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(empty)
          controller.enqueue(new TextEncoder().encode('a\nb'))
          controller.close()
        },
      }),
    )
    const form = [
      { name: 'a\nb"', value: { kind: 'text', value: '雪\rx\ny\r\nz' } },
      multipartFile(body, 3, 'a"b\rc\nd'),
    ]
    await sendMultipart(ctx, form, async (req) => {
      expect(req.headers.get('content-length')).toBeNull()
      expect(req.headers.get('x-client')).toBe('Blood')
      const boundary = req.headers.get('content-type')?.split('boundary=')[1]
      expect(boundary).toBeTruthy()
      expect(await req.text()).toBe(
        [
          '--' + boundary,
          'Content-Disposition: form-data; name="a%0D%0Ab%22"',
          '',
          '雪',
          'x',
          'y',
          'z',
          '--' + boundary,
          'Content-Disposition: form-data; name="file"; filename="a%22b%0Dc%0Ad"',
          'Content-Type: application/octet-stream',
          '',
          'a\nb',
          '--' + boundary + '--',
          '',
        ].join('\r\n'),
      )
      return new Response(null)
    })
    expect(() => ctx.streams.take(body.id)).toThrow('Unknown stream')
  })

  it('cancels a pending read and every unstarted file when the receiver stops', async () => {
    const ctx = new Invocation({})
    const pulled = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const cancel = vi.fn<() => Promise<void>>(() => cleanup.promise)
    const release = vi.fn<() => void>()
    const first = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled.resolve()
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const next = new ReadableStream<Uint8Array>({ cancel: release }, { highWaterMark: 0 })
    const fields = [
      multipartFile(ctx.streams.add(first), 1),
      multipartFile(ctx.streams.add(next), 3),
    ]
    await sendMultipart(ctx, fields, async (req) => {
      if (!req.body) throw new TypeError('Missing form')
      const reader = req.body.getReader()
      await reader.read()
      const pending = reader.read()
      await pulled.promise
      expect(first.locked).toBe(true)
      expect(next.locked).toBe(false)
      const canceled = reader.cancel()
      expect(await pending).toEqual({ done: true, value: undefined })
      expect(first.locked).toBe(false)
      cleanup.resolve()
      await canceled
      reader.releaseLock()
      return new Response(null)
    })
    expect(first.locked).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([1, 3])(
    'rejects a size of %i for a two-byte file and releases the later file',
    async (size) => {
      const ctx = new Invocation({})
      const first = ctx.streams.add(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(0, 255))
            controller.close()
          },
        }),
      )
      const cancel = vi.fn<() => void>()
      const next = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
      await expect(
        sendMultipart(ctx, [multipartFile(first, size), multipartFile(next, 0)], async (req) => {
          await req.arrayBuffer()
          return new Response(null)
        }),
      ).rejects.toThrow(/Short form file|Oversized form file/)
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it('keeps earlier files available when a later file has a read in progress', async () => {
    const ctx = new Invocation({})
    const initial = new ReadableStream<Uint8Array>()
    const first = ctx.streams.add(initial)
    const pulled = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const second = ctx.streams.add(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled.resolve(controller)
          },
        },
        { highWaterMark: 0 },
      ),
    )
    const reading = ctx.streams.run('stream.read', second.id)
    const controller = await pulled.promise
    const fetch = vi.fn<(req: Request) => Promise<Response>>()
    await expect(
      sendMultipart(ctx, [multipartFile(first, 0), multipartFile(second, 1)], fetch),
    ).rejects.toThrow('Stream read in progress')
    expect(fetch).not.toHaveBeenCalled()
    controller.enqueue(Uint8Array.of(7))
    controller.close()
    expect(await reading).toEqual(Uint8Array.of(7))
    expect(ctx.streams.take(first.id)).toBe(initial)
    await initial.cancel()
    ctx.streams.dispose()
  })

  it('checks all file handles and metadata before transferring any stream', async () => {
    const ctx = new Invocation({})
    const source = new ReadableStream<Uint8Array>()
    const body = ctx.streams.add(source)
    const fetch = vi.fn<(req: Request) => Promise<Response>>()
    await expect(
      sendMultipart(ctx, [multipartFile(body, 0), multipartFile(body, 0)], fetch),
    ).rejects.toThrow(TypeError)
    await expect(
      sendMultipart(ctx, [multipartFile(body, 0), multipartFile({ id: 400 }, 0)], fetch),
    ).rejects.toThrow('Unknown stream')
    await expect(
      sendMultipart(ctx, [multipartFile(body, 0, 'a', 'text/plain\r\nx: 1')], fetch),
    ).rejects.toThrow(TypeError)
    await expect(sendMultipart(ctx, [multipartFile(body, -1)], fetch)).rejects.toThrow(TypeError)
    await Promise.all(
      [0, -1, 1.5, 2 ** 32].map((id) =>
        expect(
          sendMultipart(ctx, [multipartFile(body, 0), multipartFile({ id }, 0)], fetch),
        ).rejects.toThrow('Invalid form file'),
      ),
    )
    const file = new ReadableStream<Uint8Array>()
    const stream = ctx.streams.add(file)
    const reader = file.getReader()
    try {
      await expect(
        sendMultipart(ctx, [multipartFile(body, 0), multipartFile(stream, 0)], fetch),
      ).rejects.toThrow('Stream already locked')
    } finally {
      reader.releaseLock()
    }
    expect(ctx.streams.take(stream.id)).toBe(file)
    await file.cancel()
    expect(fetch).not.toHaveBeenCalled()
    expect(ctx.streams.take(body.id)).toBe(source)
    await source.cancel()
  })
})

it('checks Browser Run wire values and requires a Response from the binding', async () => {
  const quickAction = vi.fn<() => Promise<unknown>>().mockResolvedValue({ status: 200 })
  const ctx = new Invocation({ BROWSER: { quickAction } })
  const render = (source: string, options: unknown, body = empty) =>
    runFetchCall('browser.pdf', { binding: 'BROWSER', source, options }, body, ctx)
  await expect(render('text', {})).rejects.toThrow('page source')
  await expect(render('html', [])).rejects.toThrow('Browser Run request')
  await expect(render('html', {}, Uint8Array.of(255))).rejects.toThrow(TypeError)
  expect(quickAction).not.toHaveBeenCalled()
  await expect(render('html', {})).rejects.toThrow('Browser Run response')
  expect(quickAction).toHaveBeenCalledExactlyOnceWith('pdf', { html: '' })
})

describe('fetch cache modes', () => {
  const invalidCf = [
    null,
    [],
    { cacheEverything: 'true' },
    { cacheKey: 0 },
    { originRangeRequests: false },
    { grpcWeb: 1 },
    { image: [] },
    { vary: [] },
    { vary: {} },
    { vary: { default: { action: 'bypass' }, headers: [] } },
    { polish: true },
    { webp: 'true' },
    { resolveOverride: 0 },
    { scrapeShield: 'false' },
    { apps: null },
    { cacheTags: ['assets', null] },
    { cacheTtl: -1 },
    { cacheTtl: 2.5 },
    { cacheTtl: 0x100000000 },
    { cacheTTL: 10 },
    { cacheTtlByStatus: [] },
    ...[false, 1.5, 0x80000000, -0x80000001].map((ttl) => ({
      cacheTtlByStatus: { 404: ttl },
    })),
  ]
  const invalidModes = ['default', 'force-cache', 'only-if-cached', 'reload', false, null]

  it.each([
    ['cf', invalidCf, 'Invalid fetch properties'],
    ['cache', invalidModes, 'Invalid fetch cache mode'],
  ] as const)(
    'rejects invalid %s before transferring an upload',
    async (field, values, message) => {
      const ctx = new Invocation({})
      const fetch = vi.fn<() => Promise<Response>>()
      const { id: target } = ctx.save({ fetch })
      const source = new ReadableStream<Uint8Array>()
      const { id: stream } = ctx.streams.add(source)
      const body = await encodeRequest(new Request('https://app/', { method: 'POST' }))
      await Promise.all(
        values.map((value) => {
          const args = { target, stream, redirect: 'manual', [field]: value }
          return expect(runFetchCall('fetch.stream', args, body, ctx)).rejects.toThrow(message)
        }),
      )
      expect(fetch).not.toHaveBeenCalled()
      expect(ctx.streams.take(stream)).toBe(source)
    },
  )
})

describe('fetch timeouts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['fetch.send', 'fetch.stream'])(
    'aborts %s and discards a late response even if the service ignores cancellation',
    async (op) => {
      const ctx = new Invocation({})
      const pending = Promise.withResolvers<Response>()
      const fetch = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockReturnValue(pending.promise)
      const { id: target } = ctx.save({ fetch })
      const req = await encodeRequest(new Request('https://app/'))
      const result = runFetchCall(op, { target, redirect: 'manual', timeout_ms: 10 }, req, ctx)
      const { signal } = fetch.mock.calls[0][0]
      await vi.advanceTimersByTimeAsync(9)
      expect(signal.aborted).toBe(false)
      await Promise.all([
        expect(result).rejects.toMatchObject({ name: 'TimeoutError' }),
        vi.advanceTimersByTimeAsync(1),
      ])
      expect(signal.aborted).toBe(true)
      const cancel = vi.fn<() => void>()
      pending.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })))
      await vi.advanceTimersByTimeAsync(0)
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each(['automatic', 'manual'] as const)(
    'preserves %s WKB1 framing across chunk boundaries in a timed response',
    async (encoding) => {
      const ctx = new Invocation({})
      const bytes = Uint8Array.from({ length: 16385 }, (_, index) => index % 251)
      const init = {
        status: 206,
        statusText: 'Partial',
        headers: { 'set-cookie': 'a=1', 'x-name': 'sample' },
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 17))
          controller.enqueue(empty)
          controller.enqueue(bytes.subarray(17, 4095))
          controller.enqueue(bytes.subarray(4095))
          controller.close()
        },
      })
      const { id: target } = ctx.save({ fetch: () => new Response(stream, init) })
      const args = { target, redirect: 'manual', timeout_ms: 1000, encode_response_body: encoding }
      const req = await encodeRequest(new Request('https://app/'))
      const wire = await runFetchCall('fetch.send', args, req, ctx)
      expect(wire).toEqual(
        await encodeResponse(new Response(bytes, init), undefined, init.statusText, encoding),
      )
      expect(stream.locked).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('cancels a stalled buffered response and leaves a transferred stream readable', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.of(1))
      },
      cancel,
    })
    const fetch = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(stream))
      .mockResolvedValueOnce(new Response('after'))
    const { id: target } = ctx.save({ fetch })
    const args = { target, redirect: 'manual', timeout_ms: 10 }
    const req = await encodeRequest(new Request('https://app/'))
    const result = runFetchCall('fetch.send', args, req, ctx)
    await Promise.all([
      expect(result).rejects.toMatchObject({ name: 'TimeoutError' }),
      vi.advanceTimersByTimeAsync(10),
    ])
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
    await runFetchCall('fetch.stream', args, req, ctx)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(await new Response(ctx.streams.take(1)).text()).toBe('after')
  })

  it('keeps the first abort reason for uploads and releases an unread body', async () => {
    const ctx = new Invocation({})
    const producer = new AbortController()
    const cancel = vi.fn<() => void>()
    const { id: stream } = ctx.streams.add(
      new ReadableStream<Uint8Array>({ cancel }),
      producer.signal,
    )
    const pending = Promise.withResolvers<Response>()
    const { id: target } = ctx.save({ fetch: () => pending.promise })
    const req = await encodeRequest(new Request('https://app/', { method: 'POST' }))
    const result = runFetchCall(
      'fetch.stream',
      { target, redirect: 'manual', stream, timeout_ms: 10 },
      req,
      ctx,
    )
    const failure = new Error('upload interrupted')
    producer.abort(failure)
    await expect(result).rejects.toBe(failure)
    expect(cancel).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    pending.resolve(new Response(null))
  })

  it('rejects an invalid timeout before consuming the upload or calling the service', async () => {
    const ctx = new Invocation({})
    const fetch = vi.fn<() => Promise<Response>>()
    const { id: target } = ctx.save({ fetch })
    const source = new ReadableStream<Uint8Array>()
    const { id: stream } = ctx.streams.add(source)
    const req = await encodeRequest(new Request('https://app/', { method: 'POST' }))
    const invalid = [-1, 1.5, 0x80000000, Number.NaN, '5', null]
    await Promise.all(
      invalid.map((timeout_ms) =>
        expect(
          runFetchCall(
            'fetch.stream',
            { target, redirect: 'manual', stream, timeout_ms },
            req,
            ctx,
          ),
        ).rejects.toThrow('Invalid fetch timeout'),
      ),
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(ctx.streams.take(stream)).toBe(source)
    expect(vi.getTimerCount()).toBe(0)
  })
})

function middlewareFixture() {
  const ctx = new Invocation({})
  const raw = new Request('https://app/', { method: 'POST', body: 'upload' })
  ctx.request = raw
  const next = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const context = {
    req: { raw, param: () => ({}) },
    res: new Response('route'),
    finalized: true,
    get: vi.fn<() => unknown>(),
    set: vi.fn<() => void>(),
    header: vi.fn<() => void>(),
  }
  ctx.hono = { context, next, delegated: false }
  const pass = () => runHonoCall('hono.next', {}, empty, ctx)
  const input = () => runFetchCall('request.body', {}, empty, ctx)
  return { pass, input, next, ctx }
}

describe('middleware delegation', () => {
  it('allows the next handler to claim the upload only once', async () => {
    const { pass, input, next } = middlewareFixture()
    await pass()
    await expect(pass()).rejects.toThrow('Invalid middleware delegation')
    await expect(input()).rejects.toThrow('Request already delegated')
    expect(next).toHaveBeenCalledOnce()
  })

  it('keeps a claimed request body with the current handler', async () => {
    const { pass, input, next, ctx } = middlewareFixture()
    expect(await input()).toEqual(json({ id: 1 }))
    await expect(pass()).rejects.toThrow('Invalid middleware delegation')
    expect(next).not.toHaveBeenCalled()
    expect(await new Response(ctx.streams.take(1)).text()).toBe('upload')
  })
})

describe('incoming request cancellation', () => {
  it('observes a disconnect without canceling independent work by default', async () => {
    const ctx = new Invocation({})
    const aborted = () => runFetchCall('request.aborted', {}, empty, ctx)
    await expect(aborted()).rejects.toThrow(MissingBinding)
    const client = new AbortController()
    ctx.request = new Request('https://app/', { signal: client.signal })
    expect(await aborted()).toEqual(json(false))
    client.abort()
    expect(await aborted()).toEqual(json(true))
    const fetch = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(new Response('ok'))
    const { id: target } = ctx.save({ fetch })
    const req = await encodeRequest(new Request('https://service/'))
    const result = await runFetchCall('fetch.send', { target, redirect: 'manual' }, req, ctx)
    expect(await decodeResponse(result).text()).toBe('ok')
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(false)
  })

  it('checks the disconnect option before consuming the upload', async () => {
    const ctx = new Invocation({})
    const fetch = vi.fn<() => Promise<Response>>()
    const { id: target } = ctx.save({ fetch })
    const source = new ReadableStream<Uint8Array>()
    const { id: stream } = ctx.streams.add(source)
    const req = await encodeRequest(new Request('https://service/', { method: 'POST' }))
    const send = (cancel_on_disconnect: unknown) =>
      runFetchCall(
        'fetch.stream',
        { target, stream, redirect: 'manual', cancel_on_disconnect },
        req,
        ctx,
      )
    await expect(send('yes')).rejects.toThrow(TypeError)
    await expect(send(true)).rejects.toThrow(MissingBinding)
    const failure = new Error('gone')
    ctx.request = new Request('https://app/', { signal: AbortSignal.abort(failure) })
    await expect(send(true)).rejects.toBe(failure)
    expect(ctx.streams.take(stream)).toBe(source)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['client', 'upload'])(
    'honors the first %s failure with both signals and a timer',
    async (first) => {
      const ctx = new Invocation({})
      const client = new AbortController()
      const producer = new AbortController()
      ctx.request = new Request('https://app/', { signal: client.signal })
      const cancel = vi.fn<() => void>()
      const { id: stream } = ctx.streams.add(
        new ReadableStream<Uint8Array>({ cancel }),
        producer.signal,
      )
      const pending = Promise.withResolvers<Response>()
      const fetch = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockReturnValue(pending.promise)
      const { id: target } = ctx.save({ fetch })
      const req = await encodeRequest(new Request('https://service/', { method: 'POST' }))
      const result = runFetchCall(
        'fetch.stream',
        { target, stream, redirect: 'manual', cancel_on_disconnect: true, timeout_ms: 5000 },
        req,
        ctx,
      )
      const failure = new Error(first)
      const [early, late] = first === 'client' ? [client, producer] : [producer, client]
      early.abort(failure)
      late.abort()
      await expect(result).rejects.toBe(failure)
      expect(fetch.mock.calls[0][0].signal.reason).toBe(failure)
      expect(cancel).toHaveBeenCalledOnce()
      pending.resolve(new Response(null))
    },
  )

  it('interrupts a buffered read without a timeout', async () => {
    const ctx = new Invocation({})
    const client = new AbortController()
    ctx.request = new Request('https://app/', { signal: client.signal })
    const reading = Promise.withResolvers<void>()
    const cancel = vi.fn<() => void>()
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve()
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    )
    const { id: target } = ctx.save({ fetch: () => response })
    const req = await encodeRequest(new Request('https://service/'))
    const result = runFetchCall(
      'fetch.send',
      { target, redirect: 'manual', cancel_on_disconnect: true },
      req,
      ctx,
    )
    await reading.promise
    client.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.body?.locked).toBe(false)
  })
})

describe('request form data', () => {
  const formType = 'application/x-www-form-urlencoded'
  const submit = (ctx: Invocation, id: number, limit: number) =>
    runFetchCall('request.formStream', { content_type: formType, id, limit }, empty, ctx)

  it('takes a partially read stream once and counts only the remaining bytes', async () => {
    const ctx = new Invocation({})
    const chunks = ['prefix', 'a=1', '&a=2'].map((s) => new TextEncoder().encode(s))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const { id } = ctx.streams.add(stream)
    expect(await ctx.streams.run('stream.read', id)).toEqual(chunks[0])
    expect(await submit(ctx, id, 7)).toEqual(
      json({
        kind: 'parsed',
        form: {
          entries: [
            { name: 'a', value: { kind: 'text', value: '1' } },
            { name: 'a', value: { kind: 'text', value: '2' } },
          ],
        },
      }),
    )
    expect(stream.locked).toBe(false)
    await expect(submit(ctx, id, 7)).rejects.toThrow('Unknown stream')
  })

  it('cancels at the first over-limit chunk without pulling the rest or losing the size', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'))
    const pull = vi.fn<(controller: ReadableStreamDefaultController<Uint8Array>) => void>(
      (controller) => controller.enqueue(Uint8Array.of(1, 2, 3)),
    )
    const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const { id } = ctx.streams.add(stream)
    expect(await submit(ctx, id, 4)).toEqual(json({ kind: 'tooLarge', size: 6 }))
    expect(cancel).toHaveBeenCalledOnce()
    expect(pull).toHaveBeenCalledTimes(2)
    expect(stream.locked).toBe(false)
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
  })

  it('returns an overflow without waiting for an unconsumed sibling', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const [form, sibling] = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2, 3))
      },
      cancel,
    }).tee()
    const { id } = ctx.streams.add(form)
    try {
      expect(await submit(ctx, id, 2)).toEqual(json({ kind: 'tooLarge', size: 3 }))
      expect(form.locked).toBe(false)
      expect(cancel).not.toHaveBeenCalled()
    } finally {
      await sibling.cancel()
    }
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('propagates a source failure separately from malformed form data', async () => {
    const ctx = new Invocation({})
    const error = new TypeError('disconnected')
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw error
      },
    })
    const { id } = ctx.streams.add(stream)
    await expect(submit(ctx, id, 12)).rejects.toBe(error)
    expect(stream.locked).toBe(false)
  })

  it('rejects invalid budgets before transferring a stream', async () => {
    const ctx = new Invocation({})
    const { id } = ctx.streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close()
        },
      }),
    )
    const limits = [-1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]
    await Promise.all(
      limits.map((limit) => expect(submit(ctx, id, limit)).rejects.toThrow('Invalid form stream')),
    )
    expect(await submit(ctx, id, 0)).toEqual(json({ kind: 'parsed', form: { entries: [] } }))
  })

  it('decodes only the requested view and preserves repeated names, spaces and empty values', async () => {
    const ctx = new Invocation({})
    const args = { content_type: 'application/x-www-form-urlencoded;charset=utf-8' }
    const data = new TextEncoder().encode('!tag=tea+time&tag=%E9%9B%AA%2B&X=&tag=!')
    expect(await runFetchCall('request.formData', args, data.subarray(1, -1), ctx)).toEqual(
      json({
        entries: [
          { name: 'tag', value: { kind: 'text', value: 'tea time' } },
          { name: 'tag', value: { kind: 'text', value: '雪+' } },
          { name: 'X', value: { kind: 'text', value: '' } },
          { name: 'tag', value: { kind: 'text', value: '' } },
        ],
      }),
    )
  })

  it('keeps identically named files and text in wire order with independent file bodies', async () => {
    const ctx = new Invocation({})
    const form = new FormData()
    const bytes = Uint8Array.of(0, 255, 1, 2)
    form.append('item', new Blob([bytes], { type: 'image/png' }), 'test.png')
    form.append('item', 'description')
    form.append('item', new Blob([]), 'empty')
    const request = new Request('https://app', { method: 'POST', body: form })
    const content_type = request.headers.get('Content-Type')
    const data = new Uint8Array(await request.arrayBuffer())
    expect(await runFetchCall('request.formData', { content_type }, data, ctx)).toEqual(
      json({
        entries: [
          {
            name: 'item',
            value: {
              kind: 'file',
              filename: 'test.png',
              mime_type: 'image/png',
              size: 4,
              body: { id: 1 },
            },
          },
          { name: 'item', value: { kind: 'text', value: 'description' } },
          {
            name: 'item',
            value: {
              kind: 'file',
              filename: 'empty',
              mime_type: 'application/octet-stream',
              size: 0,
              body: { id: 2 },
            },
          },
        ],
      }),
    )
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
    expect(await ctx.streams.run('stream.read', 1)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 1)).toHaveLength(0)
  })

  it('distinguishes an empty form from an invalid body', async () => {
    const ctx = new Invocation({})
    const parse = (content_type: string) =>
      runFetchCall('request.formData', { content_type }, empty, ctx)
    expect(await parse('application/x-www-form-urlencoded')).toEqual(json({ entries: [] }))
    expect(await parse('application/json')).toEqual(json(null))
    expect(await parse('multipart/form-data')).toEqual(json(null))
    expect(await parse('multipart/form-data; boundary=x')).toEqual(json(null))
  })
})

class TestPeer extends EventTarget {
  binaryType = 'blob'
  readyState: number = WebSocket.OPEN
  accept = vi.fn<() => void>()
  send = vi.fn<WebSocket['send']>()
  close = vi.fn<WebSocket['close']>(() => {
    this.readyState = WebSocket.CLOSING
  })

  rejectCloseCode() {
    const failure = new DOMException('Invalid WebSocket close code', 'InvalidAccessError')
    this.close.mockImplementationOnce(() => {
      throw failure
    })
    return failure
  }

  message(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  response(protocol?: string) {
    const response = new Response(null)
    if (protocol !== undefined) response.headers.set('sec-websocket-protocol', protocol)
    Object.defineProperties(response, { status: { value: 101 }, webSocket: { value: this } })
    return response
  }
}

function websocketClient() {
  const clients = new WebSocketClients()
  const ctx = new Invocation({})
  const peer = new TestPeer()
  const fetch = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockResolvedValue(peer.response('echo'))
  const { id: target } = ctx.save({ fetch })
  const run = (op: string, args: Record<string, unknown>, body = empty) =>
    clients.run('websocket.client.' + op, args, body, ctx)
  const open = async (method = 'GET') => {
    const req = new Request('https://service/ws', {
      method,
      headers: { 'sec-websocket-protocol': 'jobs, echo', 'x-test': 'kept' },
    })
    return run('open', { target, redirect: 'manual' }, (await encodeRequest(req)).slice())
  }
  const receive = (timeout = 0, id = 1) => run('receive', { id, timeout_ms: timeout })
  return { clients, peer, fetch, run, open, receive, target, ctx }
}

describe('outbound WebSocket clients', () => {
  it('passes the cache mode to the upgrade request', async () => {
    const { target, run, fetch } = websocketClient()
    const req = await encodeRequest(
      new Request('https://service/ws', { headers: { 'sec-websocket-protocol': 'echo' } }),
    )
    await run('open', { target, redirect: 'manual', cache: 'no-store' }, req.slice())
    expect(fetch.mock.calls[0][0].cache).toBe('no-store')
    await run('close', { id: 1, code: 1000 })
  })

  it('observes a disconnect while opening an outbound WebSocket without a deadline', async () => {
    const { target, ctx, fetch, run } = websocketClient()
    const controller = new AbortController()
    ctx.request = new Request('https://app/', { signal: controller.signal })
    const pending = Promise.withResolvers<Response>()
    fetch.mockReturnValueOnce(pending.promise)
    const req = await encodeRequest(new Request('https://service/ws'))
    const opening = run(
      'open',
      { target, redirect: 'manual', cancel_on_disconnect: true },
      req.slice(),
    )
    controller.abort()
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
    pending.resolve(new Response(null, { status: 400 }))
  })

  it('aborts a stalled handshake and closes a late upgrade without publishing a handle', async () => {
    vi.useFakeTimers()
    try {
      const { target, peer, fetch, run } = websocketClient()
      const pending = Promise.withResolvers<Response>()
      fetch.mockReturnValueOnce(pending.promise)
      const req = await encodeRequest(new Request('https://service/ws'))
      const opening = run('open', { target, redirect: 'manual', timeout_ms: 20 }, req.slice())
      await Promise.all([
        expect(opening).rejects.toMatchObject({ name: 'TimeoutError' }),
        vi.advanceTimersByTimeAsync(20),
      ])
      expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
      pending.resolve(peer.response())
      await vi.advanceTimersByTimeAsync(0)
      expect(peer.close).toHaveBeenCalledOnce()
      await expect(run('text', { id: 1 })).rejects.toThrow('Unknown WebSocket')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the handshake timer as soon as an upgrade is accepted', async () => {
    vi.useFakeTimers()
    try {
      const { target, peer, fetch, run, receive } = websocketClient()
      const req = await encodeRequest(
        new Request('https://service/ws', { headers: { 'sec-websocket-protocol': 'echo' } }),
      )
      const args = { target, redirect: 'manual', timeout_ms: 20 }
      await expect(run('open', { ...args, timeout_ms: -1 }, req.slice())).rejects.toThrow(
        'Invalid fetch timeout',
      )
      expect(fetch).not.toHaveBeenCalled()
      await run('open', args, req.slice())
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(40)
      expect(fetch.mock.calls[0][0].signal.aborted).toBe(false)
      peer.message('still open')
      expect(await receive()).toEqual(Uint8Array.of(0, ...new TextEncoder().encode('still open')))
      await run('close', { id: 1, code: 1000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('negotiates an offered protocol and preserves text, binary and close order', async () => {
    const { peer, fetch, run, open, receive } = websocketClient()
    expect(await open()).toStrictEqual(json({ id: 1, protocol: 'echo' }))
    const [request] = fetch.mock.calls[0]
    expect(request.redirect).toBe('manual')
    expect(request.headers.get('upgrade')).toBe('websocket')
    expect(request.headers.get('x-test')).toBe('kept')
    expect(peer.binaryType).toBe('arraybuffer')
    expect(peer.accept).toHaveBeenCalledOnce()
    const bytes = Uint8Array.of(255, 0, 1)
    const text = new TextEncoder().encode('雪\0')
    await run('text', { id: 1 }, text)
    const view = Uint8Array.of(1, ...bytes, 2).subarray(1, -1)
    await run('binary', { id: 1 }, view)
    view.fill(0)
    expect(peer.send.mock.calls).toEqual([['雪\0'], [bytes]])
    const waiting = receive()
    peer.message('雪\0')
    peer.message(bytes.buffer)
    peer.message('')
    peer.readyState = WebSocket.CLOSED
    peer.dispatchEvent(new CloseEvent('close', { code: 4000, reason: 'bye', wasClean: true }))
    const info = json({ code: 4000, reason: 'bye', was_clean: true })
    expect(await waiting).toStrictEqual(Uint8Array.of(0, ...text))
    expect(await receive()).toStrictEqual(Uint8Array.of(1, ...bytes))
    expect(await receive()).toStrictEqual(Uint8Array.of(0))
    expect(await receive()).toStrictEqual(Uint8Array.of(2, ...info))
    await expect(receive()).rejects.toThrow('closed')
    await expect(run('text', { id: 1 })).rejects.toThrow('closed')
    await run('close', { id: 1, code: 1000 })
    expect(peer.close).not.toHaveBeenCalled()
    await expect(receive()).rejects.toThrow('Unknown WebSocket')
  })

  it('frames short and long WebSocket text identically for clients and hibernating objects', async () => {
    const { clients, open, receive, peer } = websocketClient()
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    await open()
    const messages = [4096, 4097, 16384, 65536].map(
      (length) => '\uFEFF' + '\0'.repeat(length - 4) + '茶🍵',
    )
    for (const text of messages) {
      peer.message(text)
      const current = webSocketMessageFrame(text)
      expect(current[0]).toBe(0)
      expect(current.buffer.byteLength).toBe(1 + new TextEncoder().encode(text).length)
      expect(decoder.decode(current.subarray(1))).toBe(text)
    }
    const frames = await Promise.all(messages.map(() => receive()))
    expect(frames.map((bytes) => decoder.decode(bytes.subarray(1)))).toEqual(messages)
    clients.dispose()
  })

  it('times out only the current receive and never loses the next message', async () => {
    const { clients, open, receive, peer } = websocketClient()
    await open()
    vi.useFakeTimers()
    try {
      const result = receive(30)
      await expect(receive(1)).rejects.toThrow('Concurrent')
      vi.advanceTimersByTime(30)
      await expect(result).rejects.toMatchObject({ name: 'TimeoutError' })
      peer.message('a')
      expect(await receive()).toStrictEqual(Uint8Array.of(0, 97))
      const waiting = receive(10)
      peer.message('b')
      expect(await waiting).toStrictEqual(Uint8Array.of(0, 98))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      clients.dispose()
    }
  })

  it('cancels rejected upgrades and closes sockets with unoffered protocols', async () => {
    const { peer, fetch, open, receive } = websocketClient()
    await expect(open('POST')).rejects.toThrow('request')
    expect(fetch).not.toHaveBeenCalled()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 403 }))
    await expect(open()).rejects.toThrow('upgrade rejected')
    expect(cancel).toHaveBeenCalledOnce()
    fetch.mockResolvedValueOnce(peer.response('bad'))
    await expect(open()).rejects.toThrow('protocol')
    expect(peer.close).toHaveBeenCalledOnce()
    await expect(receive()).rejects.toThrow('Unknown WebSocket')
  })

  it('isolates handles, validates timeout and close arguments and cleans up pending reads', async () => {
    const { clients, peer, open, fetch, run, receive } = websocketClient()
    const other = new TestPeer()
    await open()
    fetch.mockResolvedValueOnce(other.response())
    expect(await open()).toStrictEqual(json({ id: 2, protocol: null }))
    await expect(run('receive', { id: 1 })).rejects.toThrow('timeout')
    await expect(receive(-1)).rejects.toThrow('timeout')
    await expect(receive(0x80000000)).rejects.toThrow('timeout')
    await expect(run('close', { id: 1, code: 1006 })).rejects.toThrow('close')
    await expect(run('close', { id: 1, code: 4000 }, new Uint8Array(124))).rejects.toThrow('close')
    const waiting = receive(1000, 2)
    await run('close', { id: 1, code: 4000 }, new TextEncoder().encode('done'))
    expect(peer.close).toHaveBeenCalledExactlyOnceWith(4000, 'done')
    expect(other.close).not.toHaveBeenCalled()
    clients.dispose()
    await expect(waiting).rejects.toThrow('closed')
    clients.dispose()
    expect(other.close).toHaveBeenCalledExactlyOnceWith(1000, '')
  })

  it('finishes an automatic close when the runtime forbids the error code', async () => {
    const { open, peer, receive, clients } = websocketClient()
    await open()
    peer.rejectCloseCode()
    const result = receive()
    peer.dispatchEvent(new Event('error'))
    expect(await result).toStrictEqual(Uint8Array.of(3))
    expect(peer.close.mock.calls).toEqual([[1011], []])
    clients.dispose()
    expect(peer.close).toHaveBeenCalledTimes(2)
  })

  it('delivers the original close event even when its code cannot be echoed', async () => {
    const { open, peer, receive } = websocketClient()
    await open()
    peer.readyState = WebSocket.CLOSING
    peer.rejectCloseCode()
    peer.dispatchEvent(new CloseEvent('close', { code: 1001, reason: 'away', wasClean: true }))
    expect(peer.close.mock.calls).toEqual([[1001, 'away'], []])
    const info = json({ code: 1001, reason: 'away', was_clean: true })
    expect(await receive()).toStrictEqual(Uint8Array.of(2, ...info))
  })

  it('propagates a rejected explicit close code to the caller', async () => {
    const { open, peer, run, clients } = websocketClient()
    await open()
    const failure = peer.rejectCloseCode()
    await expect(run('close', { id: 1, code: 1011 })).rejects.toBe(failure)
    expect(peer.close).toHaveBeenCalledExactlyOnceWith(1011, '')
    clients.dispose()
  })

  it('counts UTF-8 bytes, returns capacity after a receive and closes one byte over budget', async () => {
    const { open, peer, receive, clients } = websocketClient()
    await open()
    peer.message('雪')
    peer.message(new ArrayBuffer(32 * 1024 * 1024 - 3))
    expect(peer.close).not.toHaveBeenCalled()
    expect(await receive()).toStrictEqual(Uint8Array.of(0, 233, 155, 170))
    peer.message('雪')
    expect(peer.close).not.toHaveBeenCalled()
    peer.message('x')
    expect(peer.close).toHaveBeenCalledExactlyOnceWith(1013)
    expect((await receive()).byteLength).toBe(32 * 1024 * 1024 - 2)
    expect(await receive()).toStrictEqual(Uint8Array.of(0, 233, 155, 170))
    expect(await receive()).toStrictEqual(Uint8Array.of(3))
    clients.dispose()
  })

  it('preserves queued messages before one error on backlog overflow', async () => {
    const { open, peer, receive, clients } = websocketClient()
    await open()
    for (let i = 0; i < 128; i++) peer.message(new ArrayBuffer(0))
    expect(peer.close).not.toHaveBeenCalled()
    peer.message('overflow')
    expect(peer.close).toHaveBeenCalledExactlyOnceWith(1013)
    peer.message('ignored')
    const events = await Promise.all(Array.from({ length: 128 }, () => receive()))
    expect(events.every((event) => event.length === 1 && event[0] === 1)).toBe(true)
    expect(await receive()).toStrictEqual(Uint8Array.of(3))
    await expect(receive()).rejects.toThrow('closed')
    clients.dispose()
  })
})

describe('stream parts', () => {
  it.each([0, -1, 0.1, null, '4', 0x1_0000_0000])(
    'rejects part size %s without consuming the stream',
    async (size) => {
      const streams = new Streams()
      const { id } = streams.add(new Blob(['bytes']).stream())
      await expect(streams.run('stream.part', id, size)).rejects.toThrow('Invalid part size')
      expect(await new Response(streams.take(id)).text()).toBe('bytes')
    },
  )

  it('does not publish an incomplete part after disposal', async () => {
    const streams = new Streams()
    const waiting = Promise.withResolvers<void>()
    const input = new ReadableStream<Uint8Array>(
      {
        start(c) {
          c.enqueue(Uint8Array.of(1, 2))
        },
        pull() {
          waiting.resolve()
        },
      },
      { highWaterMark: 0 },
    )
    const { id } = streams.add(input)
    const reading = streams.run('stream.part', id, 3)
    await waiting.promise
    expect(() => streams.take(id)).toThrow('Stream read in progress')
    streams.dispose()
    await expect(reading).rejects.toThrow('Unknown stream')
    expect(input.locked).toBe(false)
    expect(() => streams.take(2)).toThrow('Unknown stream')
  })

  it('fills a part across empty chunks without waiting for the following byte', async () => {
    const streams = new Streams()
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.of(0, 1))
        c.enqueue(empty)
        c.enqueue(Uint8Array.of(2, 3))
      },
      cancel,
    })
    const { id } = streams.add(source)
    expect(await streams.run('stream.readInto', id, 1)).toEqual(Uint8Array.of(0))
    expect(await streams.run('stream.part', id, 3)).toEqual(json({ body: { id: 2 }, size: 3 }))
    await streams.run('stream.cancel', id)
    expect(cancel).toHaveBeenCalledOnce()
    expect(source.locked).toBe(false)
    const bytes = new Uint8Array(await new Response(streams.take(2)).arrayBuffer())
    expect(bytes).toEqual(Uint8Array.of(1, 2, 3))
  })

  it('keeps partial reads, a short final part and EOF separate', async () => {
    const streams = new Streams()
    const { id } = streams.add(new Blob(['onetwox']).stream())
    expect(await streams.run('stream.part', id, 3)).toEqual(json({ body: { id: 2 }, size: 3 }))
    expect(await streams.run('stream.readInto', id, 3)).toEqual(new TextEncoder().encode('two'))
    expect(await streams.run('stream.part', id, 3)).toEqual(json({ body: { id: 3 }, size: 1 }))
    expect(await streams.run('stream.part', id, 3)).toEqual(json(null))
    expect(await new Response(streams.take(3)).text()).toBe('x')
    expect(await new Response(streams.take(2)).text()).toBe('one')
  })
})

describe('stream read timeouts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['stream.read', 'stream.readInto', 'stream.part'])(
    'expires %s even when the source ignores cancellation',
    async (op) => {
      const streams = new Streams()
      const cancel = vi.fn<() => Promise<void>>(() => new Promise<void>(() => {}))
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(empty)
        },
        cancel,
      })
      const { id } = streams.add(input)
      const reading = streams.run(op, id, 1, 10)
      await vi.advanceTimersByTimeAsync(9)
      expect(cancel).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(1)
      await Promise.all([
        expect(reading).rejects.toMatchObject({ name: 'TimeoutError' }),
        vi.advanceTimersByTimeAsync(1),
      ])
      expect(cancel).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'TimeoutError' }),
      )
      expect(vi.getTimerCount()).toBe(0)
      expect(input.locked).toBe(false)
      expect(() => streams.take(id)).toThrow('Unknown stream')
    },
  )

  it('clears timers for data, saved bytes, EOF and failed reads', async () => {
    const streams = new Streams()
    const cancel = vi.fn<() => void>()
    const { id } = streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2))
          controller.close()
        },
        cancel,
      }),
    )
    await Promise.all(
      [null, -1, 0.5, '1', 0x80000000].map((timeout) =>
        expect(streams.run('stream.readInto', id, 1, timeout)).rejects.toThrow('timeout'),
      ),
    )
    expect(await streams.run('stream.readInto', id, 1, 2)).toEqual(Uint8Array.of(1))
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30)
    expect(await streams.run('stream.read', id, undefined, 2)).toEqual(Uint8Array.of(2))
    expect(await streams.run('stream.read', id, undefined, 2)).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(cancel).not.toHaveBeenCalled()
    const bad = streams.add(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error('broken'))
        },
      }),
    )
    await expect(streams.run('stream.read', bad.id, undefined, 2)).rejects.toThrow('broken')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('invocation resources', () => {
  it.each(['fetch.send', 'fetch.stream'])(
    'captures the %s payload before dispatch can suspend',
    async (op) => {
      const ctx = new Invocation({})
      const fetch = vi.fn<(req: Request) => Response>(() => new Response(null, { status: 204 }))
      const { id: target } = ctx.save({ fetch })
      const body = Uint8Array.of(255, 0, 65)
      const frame = await encodeRequest(new Request('https://service/', { method: 'POST', body }))
      const pending = runFetchCall(op, { target, redirect: 'manual' }, frame, ctx)
      frame.fill(0)
      await pending
      expect(await fetch.mock.calls[0][0].bytes()).toEqual(body)
    },
  )

  it('reads into successive buffers without pulling past the unread part of a chunk', async () => {
    const streams = new Streams()
    const data = Uint8Array.from({ length: 65543 }, (_, i) => i % 251)
    let pulls = 0
    const input = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          if (pulls === 1) controller.enqueue(empty)
          else if (pulls === 2) controller.enqueue(data)
          else {
            controller.enqueue(Uint8Array.of(1, 3))
            controller.close()
          }
        },
      },
      { highWaterMark: 0 },
    )
    const { id } = streams.add(input)
    const header = await streams.run('stream.readInto', id, 3)
    expect(header).toEqual(data.subarray(0, 3))
    expect(header.buffer).toBe(data.buffer)
    expect(await streams.run('stream.used', id)).toEqual(json(true))
    expect(await streams.run('stream.readInto', id, 4097)).toEqual(data.subarray(3, 4100))
    expect(await streams.run('stream.read', id)).toEqual(data.subarray(4100))
    expect(pulls).toBe(2)
    expect(await streams.run('stream.readInto', id, 8)).toEqual(Uint8Array.of(1, 3))
    expect(await streams.run('stream.readInto', id, 8)).toHaveLength(0)
    expect(await streams.run('stream.read', id)).toHaveLength(0)
    expect(input.locked).toBe(false)
  })

  it.each(['take', 'stream.tee', 'stream.compress', 'stream.withLength'])(
    'transfers the unread prefix and following chunks with %s',
    async (action) => {
      const streams = new Streams()
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3, 4, 5))
          controller.enqueue(Uint8Array.of(6, 7))
          controller.close()
        },
      })
      const { id } = streams.add(input)
      expect(await streams.run('stream.readInto', id, 2)).toEqual(Uint8Array.of(1, 2))
      const expected = Uint8Array.of(3, 4, 5, 6, 7)
      const collect = async (stream: number) =>
        new Uint8Array(await new Response(streams.take(stream)).arrayBuffer())
      async function transfer() {
        if (action === 'take') return [await collect(id)]
        if (action === 'stream.withLength') {
          await streams.run(action, id, expected.byteLength)
          return [await collect(2)]
        }
        if (action === 'stream.tee') {
          await streams.run(action, id)
          return Promise.all([collect(2), collect(3)])
        }
        await streams.run(action, id, 'gzip')
        return [new Uint8Array(gunzipSync(await collect(2)))]
      }
      expect(await transfer()).toEqual(action === 'stream.tee' ? [expected, expected] : [expected])
      expect(() => streams.take(id)).toThrow('Unknown stream')
      expect(input.locked).toBe(false)
    },
  )

  it.each(['stream.cancel', 'stream.discard'])(
    'releases the handle on cleanup failure with %s',
    async (op) => {
      const streams = new Streams()
      const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3))
        },
        cancel,
      })
      const { id } = streams.add(input)
      expect(await streams.run('stream.readInto', id, 1)).toEqual(Uint8Array.of(1))
      const [result] = await Promise.allSettled([streams.run(op, id)])
      expect(result).toEqual(
        op === 'stream.cancel'
          ? { status: 'rejected', reason: new Error('cleanup failed') }
          : { status: 'fulfilled', value: empty },
      )
      expect(cancel).toHaveBeenCalledOnce()
      expect(input.locked).toBe(false)
      expect(() => streams.take(id)).toThrow('Unknown stream')
    },
  )

  it('does not let a second read or transfer skip over an in-flight bounded read', async () => {
    const streams = new Streams()
    const source = Promise.withResolvers<Uint8Array>()
    const cancel = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          controller.enqueue(await source.promise)
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const { id } = streams.add(input)
    const first = streams.run('stream.readInto', id, 1)
    await expect(streams.run('stream.read', id)).rejects.toThrow('in progress')
    expect(() => streams.take(id)).toThrow('in progress')
    source.resolve(Uint8Array.of(1, 2))
    expect(await first).toEqual(Uint8Array.of(1))
    await streams.run('stream.cancel', id)
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.locked).toBe(false)
  })

  it.each([true, false])(
    'releases unused streams when the last shared entry ends, foreground first %s',
    async (foregroundFirst) => {
      const ctx = new Invocation({})
      const cancel = vi.fn<() => void>()
      const stream = new ReadableStream<Uint8Array>({ cancel })
      const { id } = ctx.streams.add(stream)
      const foreground = Promise.withResolvers<void>()
      const task = Promise.withResolvers<void>()
      const run = ctx.runEntry(() => foreground.promise)
      const background = ctx.runEntry(() => task.promise)
      const [first, last] = foregroundFirst ? [foreground, task] : [task, foreground]
      first.resolve()
      await (foregroundFirst ? run : background)
      expect(cancel).not.toHaveBeenCalled()
      expect(await ctx.streams.run('stream.used', id)).toEqual(json(false))
      last.resolve()
      await Promise.all([run, background])
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    },
  )

  it('lets a background task take a generated branch after the foreground ends', async () => {
    const ctx = new Invocation({})
    const { signal } = new AbortController()
    const inputCancel = vi.fn<() => void>()
    const outputCancel = vi.fn<() => void>()
    const input = ctx.streams.add(new ReadableStream({ cancel: inputCancel }))
    const output = ctx.streams.add(new ReadableStream({ cancel: outputCancel }), signal)
    const producer = Promise.withResolvers<void>()
    const running = ctx.runEntry(() => producer.promise, signal)
    const startTask = Promise.withResolvers<number>()
    const task = ctx.runEntry(async () => ctx.streams.take(await startTask.promise))
    const branches = await ctx.runEntry(() => ctx.streams.run('stream.tee', output.id))
    expect(branches).toEqual(json({ first: { id: 3 }, second: { id: 4 } }))
    expect(inputCancel).not.toHaveBeenCalled()
    startTask.resolve(3)
    const branch = await task
    expect(await ctx.streams.run('stream.used', input.id)).toEqual(json(false))
    await branch.cancel()
    producer.resolve()
    await running
    expect(inputCancel).toHaveBeenCalledOnce()
    expect(outputCancel).toHaveBeenCalledOnce()
  })

  it('releases unclaimed producer chains only after the last transferred producer finishes', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const unused = vi.fn<() => void>()
    ctx.streams.add(new ReadableStream({ cancel }))
    const signals = Array.from({ length: 3 }, () => new AbortController().signal)
    const gates = signals.map(() => Promise.withResolvers<void>())
    const runs = signals.map((signal, i) => ctx.runEntry(() => gates[i].promise, signal))
    const active = await ctx.runEntry(async () => {
      const left = ctx.streams.add(new ReadableStream(), signals[0])
      const right = ctx.streams.add(new ReadableStream(), signals[1])
      const last = ctx.streams.add(new ReadableStream({ cancel: unused }), signals[2])
      await ctx.streams.run('stream.tee', last.id)
      return [ctx.streams.take(left.id), ctx.streams.take(right.id)]
    })
    gates[0].resolve()
    await runs[0]
    expect(cancel).not.toHaveBeenCalled()
    expect(unused).not.toHaveBeenCalled()
    gates[1].resolve()
    await runs[1]
    expect(cancel).toHaveBeenCalledOnce()
    expect(unused).toHaveBeenCalledOnce()
    gates[2].resolve()
    await Promise.all([...runs, ...active.map((body) => body.cancel())])
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('releases a partial read on failure without replacing the original error or closing a transferred body', async () => {
    const ctx = new Invocation({})
    const error = new Error('handler failed')
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1))
      },
      cancel,
    })
    const release = vi.fn<() => void>()
    const response = new ReadableStream<Uint8Array>({ cancel: release })
    await expect(
      ctx.runEntry(async () => {
        const { id } = ctx.streams.add(stream)
        await ctx.streams.run('stream.read', id)
        expect(stream.locked).toBe(true)
        ctx.responseBody = ctx.streams.take(ctx.streams.add(response).id)
        throw error
      }),
    ).rejects.toBe(error)
    expect(stream.locked).toBe(false)
    expect(cancel).toHaveBeenCalledOnce()
    expect(release).not.toHaveBeenCalled()
    await response.cancel()
  })

  it('preserves the original body for pass-through while cancelling unused service responses', async () => {
    const ctx = new Invocation({})
    const request = new Request('https://app/', { method: 'POST', body: 'forward me' })
    if (!request.body) throw new TypeError('Missing request body')
    ctx.request = request
    ctx.passThrough = true
    ctx.requestStream = ctx.streams.add(request.body)
    const cancel = vi.fn<() => void>()
    ctx.streams.add(new ReadableStream({ cancel }))
    const error = new Error('pass through')
    await expect(ctx.runEntry(() => Promise.reject(error))).rejects.toBe(error)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await request.text()).toBe('forward me')
  })

  it('never waits on a slow source cancellation before returning a response', async () => {
    const ctx = new Invocation({})
    const pending = Promise.withResolvers<void>()
    const cancel = vi.fn<() => Promise<void>>(() => pending.promise)
    ctx.streams.add(new ReadableStream({ cancel }))
    expect(await ctx.runEntry(() => Promise.resolve('ok'))).toBe('ok')
    expect(cancel).toHaveBeenCalledOnce()
    pending.resolve()
  })
  it('tees only the unread suffix, preserves producer signals and transfers both outputs once', async () => {
    const streams = new Streams()
    const { signal } = new AbortController()
    const original = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1))
        controller.enqueue(Uint8Array.of(2, 3))
        controller.enqueue(Uint8Array.of(4))
        controller.close()
      },
    })
    const { id } = streams.add(original, signal)
    expect(await streams.run('stream.read', id)).toEqual(Uint8Array.of(1))
    expect(await streams.run('stream.tee', id)).toEqual(
      json({ first: { id: 2 }, second: { id: 3 } }),
    )
    expect(() => streams.take(id)).toThrow('Unknown stream')
    expect(streams.signal(2)).toBe(signal)
    expect(streams.signal(3)).toBe(signal)
    const outputs = await Promise.all(
      [2, 3].map(async (n) => new Uint8Array(await new Response(streams.take(n)).arrayBuffer())),
    )
    expect(outputs).toEqual([Uint8Array.of(2, 3, 4), Uint8Array.of(2, 3, 4)])
    expect(original.locked).toBe(false)
    expect(() => streams.take(2)).toThrow('Unknown stream')
    expect(() => streams.take(3)).toThrow('Unknown stream')
  })

  it('tees an ended input into two empty streams', async () => {
    const streams = new Streams()
    const { id } = streams.add(
      new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
    )
    expect(await streams.run('stream.read', id)).toEqual(empty)
    await streams.run('stream.tee', id)
    expect(await streams.run('stream.read', 2)).toEqual(empty)
    expect(await streams.run('stream.read', 3)).toEqual(empty)
  })

  it('cancels a tee branch without waiting for its peer to read', async () => {
    const streams = new Streams()
    const cancel = vi.fn<() => void>()
    const { id } = streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3))
        },
        cancel,
      }),
    )
    await streams.run('stream.tee', id)
    await streams.run('stream.cancel', 2)
    expect(cancel).not.toHaveBeenCalled()
    expect(await streams.run('stream.read', 3)).toEqual(Uint8Array.of(1, 2, 3))
    await streams.run('stream.cancel', 3)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('propagates source errors through both tee branches', async () => {
    const streams = new Streams()
    const error = new Error('producer failed')
    const { id } = streams.add(
      new ReadableStream({
        pull() {
          throw error
        },
      }),
    )
    await streams.run('stream.tee', id)
    await Promise.all([2, 3].map((n) => expect(streams.run('stream.read', n)).rejects.toBe(error)))
    expect(() => streams.take(2)).toThrow('Unknown stream')
    expect(() => streams.take(3)).toThrow('Unknown stream')
  })
  it('reads the current secret without caching, JSON quoting or saving a JS handle', async () => {
    const get = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('\uFEFF雪\u0000"'.repeat(1024))
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('rotated')
    const ctx = new Invocation({ ACCESS: { get } })
    const read = () => runFetchCall('binding.secret', { name: 'ACCESS' }, empty, ctx)
    const encoder = new TextEncoder()
    expect(await read()).toEqual(encoder.encode('\uFEFF雪\u0000"'.repeat(1024)))
    expect(await read()).toEqual(empty)
    expect(await read()).toEqual(encoder.encode('rotated'))
    expect(get).toHaveBeenCalledTimes(3)
    expect(ctx.save('next')).toEqual({ id: 1 })
  })

  it('rejects unavailable, failed and malformed Secrets Store reads without a text fallback', async () => {
    const get = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('not provisioned'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ value: 'not text' })
      .mockResolvedValueOnce('\ud800')
    const ctx = new Invocation({ PLAIN: 'value', SECRET: { get } })
    const read = (name: string) => runFetchCall('binding.secret', { name }, empty, ctx)
    await expect(read('MISSING')).rejects.toThrow(MissingBinding)
    await expect(read('PLAIN')).rejects.toThrow('Invalid Secrets Store binding')
    await expect(read('SECRET')).rejects.toThrow('not provisioned')
    await expect(read('SECRET')).rejects.toThrow('Invalid Secrets Store result')
    await expect(read('SECRET')).rejects.toThrow('Invalid Secrets Store result')
    await expect(read('SECRET')).rejects.toThrow('Invalid Secrets Store result')
    expect(get).toHaveBeenCalledTimes(4)
  })

  it('uses the same binding value it checked', () => {
    const read = vi.fn<() => string | undefined>().mockReturnValueOnce('first')
    const env = {
      get SERVICE() {
        return read()
      },
    }
    expect(binding(env, 'SERVICE')).toBe('first')
    expect(read).toHaveBeenCalledOnce()
    expect(() => binding(env, 'SERVICE')).toThrow(MissingBinding)
    expect(() => binding(env, 'toString')).toThrow(MissingBinding)
  })

  it('dispatches by name with independent limits and invocation-local fetch handles', async () => {
    const fetch = vi.fn<(req: Request) => Response>(() => new Response('shop'))
    const get = vi.fn<(...args: unknown[]) => unknown>().mockReturnValue({ fetch })
    const ctx = new Invocation({ POOL: { get } })
    const options = {
      limits: { cpuMs: 10, subRequests: 0 },
      outbound: { account: { name: '雪', enabled: false } },
    }
    const args = { binding: 'POOL', script: 'shop', options }
    expect(await runFetchCall('binding.dispatch', args, empty, ctx)).toEqual(json({ id: 1 }))
    expect(get).toHaveBeenCalledWith('shop', {}, options)
    const req = await encodeRequest(new Request('https://tenant.example/cart'))
    const send = { target: 1, redirect: 'manual' }
    await expect(runFetchCall('fetch.send', send, req, new Invocation({}))).rejects.toThrow(
      'Unknown value',
    )
    expect(await decodeResponse(await runFetchCall('fetch.send', send, req, ctx)).text()).toBe(
      'shop',
    )
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]?.[0].redirect).toBe('manual')
  })

  it.each([
    null,
    [],
    { limit: { cpuMs: 10 } },
    { limits: null },
    { limits: { cpuMs: -1 } },
    { limits: { cpuMs: 0.5 } },
    { limits: { subRequests: 2 ** 32 } },
    { limits: { sub_requests: 0 } },
    { outbound: [] },
    { outbound: 'tenant' },
  ])('rejects invalid dispatch options %j before calling the namespace', async (options) => {
    const get = vi.fn<() => unknown>()
    const ctx = new Invocation({ POOL: { get } })
    const args = { binding: 'POOL', script: 'shop', options }
    await expect(runFetchCall('binding.dispatch', args, empty, ctx)).rejects.toThrow(TypeError)
    expect(get).not.toHaveBeenCalled()
  })

  it('never publishes a fetch handle for an invalid or missing Worker', async () => {
    const get = vi
      .fn<() => unknown>()
      .mockReturnValueOnce({})
      .mockImplementationOnce(() => {
        throw new Error('Worker not found')
      })
    const ctx = new Invocation({ POOL: { get }, BAD: {} })
    const dispatch = (bindingName: string, script: unknown) =>
      runFetchCall('binding.dispatch', { binding: bindingName, script, options: {} }, empty, ctx)
    await expect(dispatch('OTHER', 'shop')).rejects.toThrow(MissingBinding)
    await expect(dispatch('BAD', 'shop')).rejects.toThrow('Invalid dispatch namespace')
    await expect(dispatch('POOL', null)).rejects.toThrow('Invalid script name')
    await expect(dispatch('POOL', 'shop')).rejects.toThrow('Invalid dispatched Worker')
    await expect(dispatch('POOL', 'absent')).rejects.toThrow('Worker not found')
    expect(get).toHaveBeenCalledTimes(2)
    expect(ctx.save('after')).toEqual({ id: 1 })
  })

  it('validates costs and never treats a broken limiter as a successful decision', async () => {
    const limit = vi
      .fn<(args: { key: string; delta: number }) => Promise<unknown>>()
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: 'true' })
      .mockResolvedValueOnce({ success: true })
    const ctx = new Invocation({ LIMIT: { limit } })
    const check = (delta: number) =>
      runFetchCall('binding.limit', { binding: 'LIMIT', key: 'account', delta }, empty, ctx)
    await expect(check(0)).rejects.toThrow('Invalid rate limit arguments')
    await expect(check(0.5)).rejects.toThrow('Invalid rate limit arguments')
    await expect(check(2 ** 32)).rejects.toThrow('Invalid rate limit arguments')
    expect(limit).not.toHaveBeenCalled()
    expect(await check(3)).toEqual(json(false))
    expect(limit).toHaveBeenCalledWith({ key: 'account', delta: 3 })
    await expect(check(1)).rejects.toThrow('Invalid rate limit result')
    expect(await check(0xffffffff)).toEqual(json(true))
    expect(limit).toHaveBeenLastCalledWith({ key: 'account', delta: 0xffffffff })
  })

  it('reads request metadata without serializing unrelated binding data', async () => {
    const ctx = new Invocation({})
    const read = () => runFetchCall('request.metadata', {}, empty, ctx)
    expect(await read()).toEqual(json(null))
    const serialize = vi.fn<() => string>().mockReturnValue('custom data')
    const cf = { colo: 'NRT', hostMetadata: { toJSON: serialize } }
    ctx.request = Object.assign(new Request('https://example.org'), { cf })
    expect(await read()).toEqual(json({ colo: 'NRT' }))
    expect(serialize).not.toHaveBeenCalled()
    expect(await runFetchCall('request.cf', {}, empty, ctx)).toEqual(
      json({ colo: 'NRT', hostMetadata: 'custom data' }),
    )
    expect(serialize).toHaveBeenCalledOnce()
  })

  it('keeps typed bindings, arbitrary JSON and nested incoming properties local to the invocation', async () => {
    const value = {
      botManagement: { jsDetection: { passed: true } },
      tlsClientAuth: { certVerified: 'SUCCESS' },
    }
    const ctx = new Invocation({ CONFIG: value })
    ctx.request = Object.assign(new Request('https://example.org'), { cf: value })
    expect(await runFetchCall('request.cf', {}, empty, ctx)).toEqual(json(value))
    expect(await runFetchCall('binding.get', { name: 'CONFIG' }, empty, ctx)).toEqual(
      json({ id: 1 }),
    )
    expect(await runFetchCall('value.json', { id: 1 }, empty, ctx)).toEqual(json(value))
    expect(await runFetchCall('value.parse', {}, json(value), ctx)).toEqual(json({ id: 2 }))
    expect(ctx.value(2)).toEqual(value)
    const other = new Invocation({})
    await expect(runFetchCall('value.json', { id: 1 }, empty, other)).rejects.toThrow(
      'Unknown value',
    )
    await expect(runFetchCall('request.cf', {}, empty, other)).rejects.toThrow('Missing incoming')
    await expect(
      runFetchCall('binding.get', { name: 'constructor' }, empty, other),
    ).rejects.toThrow(MissingBinding)
  })

  it('reads JSON bindings and fields without retaining intermediate value handles', async () => {
    const ctx = new Invocation({ CONFIG: { locales: ['ja', 'en'] }, NONE: null, BAD: [2 ** 53] })
    const read = (name: string) => runFetchCall('binding.json', { name }, empty, ctx)
    expect(await read('CONFIG')).toEqual(json({ locales: ['ja', 'en'] }))
    expect(await read('NONE')).toEqual(json(null))
    await expect(read('BAD')).rejects.toThrow('Invalid JSON number')
    await expect(read('MISSING')).rejects.toThrow(MissingBinding)
    const object = ctx.save({ code: 0, missing: undefined })
    expect(object).toEqual({ id: 1 })
    const field = (key: string) => runFetchCall('value.field', { ...object, key }, empty, ctx)
    expect(await field('code')).toEqual(json(0))
    await expect(field('missing')).rejects.toThrow('Invalid JSON')
    await expect(field('toString')).rejects.toThrow('Missing value property')
    expect(ctx.save('next')).toEqual({ id: 2 })
  })

  it('checks numbers before saving parsed JSON and keeps the next handle available on failure', async () => {
    const ctx = new Invocation({})
    const parse = (text: string) =>
      runFetchCall('value.parse', {}, new TextEncoder().encode(text), ctx)
    await Promise.all(
      ['9007199254740993', '-9007199254740993', '1e400'].map((literal) =>
        expect(parse(`{"nested":[${literal}]}`)).rejects.toThrow('Invalid JSON number'),
      ),
    )
    await expect(parse('[9007199254740991,-9007199254740991,0.5,null]')).resolves.toEqual(
      json({ id: 1 }),
    )
    expect(ctx.value(1)).toEqual([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0.5, null])
    expect(await runFetchCall('value.field', { id: 1, key: '2' }, empty, ctx)).toEqual(json(0.5))
    expect(await runFetchCall('value.get', { id: 1, key: '3' }, empty, ctx)).toEqual(
      json({ id: 2 }),
    )
    expect(ctx.value(2)).toBeNull()
  })

  it.each([new Map(), new Date(0), new Uint8Array([255]), NaN, Infinity, 2 ** 53, undefined])(
    'converts individual fields of opaque V8 handles without silently changing %o',
    async (extra) => {
      const ctx = new Invocation({})
      const original = { name: '雪', extra }
      const value = ctx.save(original)
      await expect(runFetchCall('value.json', value, empty, ctx)).rejects.toThrow('Invalid JSON')
      expect(await runFetchCall('value.field', { ...value, key: 'name' }, empty, ctx)).toEqual(
        json('雪'),
      )
      await expect(
        runFetchCall('value.field', { ...value, key: 'extra' }, empty, ctx),
      ).rejects.toThrow('Invalid JSON')
      const member = await runFetchCall('value.get', { ...value, key: 'name' }, empty, ctx)
      const next = { id: value.id + 1 }
      expect(member).toEqual(json(next))
      const result = await runFetchCall('value.json', next, empty, ctx)
      expect(result).toEqual(json('雪'))
      expect(ctx.value(value.id)).toBe(original)
    },
  )

  it.each([
    { format: 'gzip', encode: gzipSync, decode: gunzipSync },
    { format: 'deflate', encode: deflateSync, decode: inflateSync },
    { format: 'deflate-raw', encode: deflateRawSync, decode: inflateRawSync },
  ])(
    'transfers remaining bytes through $format and decodes independently produced data',
    async ({ format, encode, decode }) => {
      const streams = new Streams()
      const { signal } = new AbortController()
      const bytes = Uint8Array.from({ length: 65539 }, (_, i) => i % 251)
      const source = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(Uint8Array.of(7))
          c.enqueue(bytes.subarray(0, 15))
          c.enqueue(bytes.subarray(15))
          c.close()
        },
      })
      const { id } = streams.add(source, signal)
      expect(await streams.run('stream.read', id)).toEqual(Uint8Array.of(7))
      expect(await streams.run('stream.compress', id, format)).toEqual(json({ id: 2 }))
      expect(() => streams.take(id)).toThrow('Unknown stream')
      expect(streams.signal(2)).toBe(signal)
      const compressed = await new Response(streams.take(2)).arrayBuffer()
      expect(decode(compressed).equals(bytes)).toBe(true)
      expect(source.locked).toBe(false)
      const data = encode(bytes)
      const input = streams.add(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(data.subarray(0, 1))
            c.enqueue(data.subarray(1))
            c.close()
          },
        }),
        signal,
      )
      expect(await streams.run('stream.decompress', input.id, format)).toEqual(json({ id: 4 }))
      expect(streams.signal(4)).toBe(signal)
      const result = await new Response(streams.take(4)).arrayBuffer()
      expect(Buffer.from(result).equals(bytes)).toBe(true)
    },
  )

  it.each(['stream.compress', 'stream.decompress'])(
    'cancels invalid %s setup and leaves no output handle',
    async (op) => {
      const streams = new Streams()
      const cancel = vi.fn<() => void>()
      const { id } = streams.add(new ReadableStream<Uint8Array>({ cancel }))
      await expect(streams.run(op, id, 'zip')).rejects.toThrow('Invalid compression format')
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => streams.take(id)).toThrow('Unknown stream')
      expect(() => streams.take(2)).toThrow('Unknown stream')
    },
  )

  it('checks the total byte count across empty chunks and split writes', async () => {
    const payload = Uint8Array.of(0, 1, 2, 3, 4, 5)
    const cases = Array.from({ length: 27 }, (_, layout) => {
      const sizes = [layout % 3, Math.floor(layout / 3) % 3, Math.floor(layout / 9)]
      const total = sizes.reduce((a, b) => a + b)
      return [total - 1, total, total + 1]
        .filter((length) => length >= 0)
        .map((length) => ({ sizes, total, length }))
    }).flat()
    const sources = await Promise.all(
      cases.map(async ({ sizes, total, length }) => {
        const streams = new Streams()
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            let offset = 0
            for (const n of sizes) {
              controller.enqueue(payload.slice(offset, offset + n))
              offset += n
            }
            controller.close()
          },
        })
        const { signal } = new AbortController()
        const { id } = streams.add(source, signal)
        expect(await streams.run('stream.withLength', id, length)).toEqual(json({ id: 2 }))
        expect(() => streams.take(id)).toThrow('Unknown stream')
        expect(streams.signal(2)).toBe(signal)
        const result = await new Response(streams.take(2)).arrayBuffer().then(
          (buffer) => new Uint8Array(buffer),
          (error: unknown) => error,
        )
        const expected =
          length === total
            ? payload.slice(0, total)
            : new TypeError(
                length < total
                  ? 'Body exceeds declared length'
                  : 'Body ended before declared length',
              )
        expect(result).toEqual(expected)
        return source
      }),
    )
    await vi.waitFor(() => expect(sources.filter((source) => source.locked)).toEqual([]))
  })

  it.each([undefined, null, -1, 0.5, '7', Number.NaN, 2 ** 53])(
    'releases invalid fixed stream length %s without creating another handle',
    async (size) => {
      const streams = new Streams()
      const cancel = vi.fn<() => void>()
      const { id } = streams.add(new ReadableStream<Uint8Array>({ cancel }))
      await expect(streams.run('stream.withLength', id, size)).rejects.toThrow(
        'Invalid body length',
      )
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => streams.take(id)).toThrow('Unknown stream')
      expect(() => streams.take(2)).toThrow('Unknown stream')
    },
  )

  it('propagates invalid gzip data as a stream error and releases both handles', async () => {
    const streams = new Streams()
    const { id } = streams.add(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(Uint8Array.of(1, 2, 3))
          c.close()
        },
      }),
    )
    await streams.run('stream.decompress', id, 'gzip')
    await expect(streams.run('stream.read', 2)).rejects.toMatchObject({
      name: 'TypeError',
      code: 'Z_DATA_ERROR',
    })
    expect(() => streams.take(id)).toThrow('Unknown stream')
    expect(() => streams.take(2)).toThrow('Unknown stream')
  })

  it.each(['stream.compress', 'stream.decompress'])(
    'cancels the upstream source when %s output is discarded',
    async (op) => {
      const streams = new Streams()
      const cancel = vi.fn<() => void>()
      const source = new ReadableStream<Uint8Array>({ cancel })
      const { id } = streams.add(source)
      await streams.run(op, id, 'gzip')
      await streams.run('stream.cancel', 2)
      await vi.waitFor(() => expect(source.locked).toBe(false))
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => streams.take(2)).toThrow('Unknown stream')
    },
  )

  it('checks full and bounded reads, cancel, transfer and used against a two-chunk model', async () => {
    const actions = [
      'stream.read',
      'stream.readInto',
      'stream.part',
      'stream.cancel',
      'stream.used',
      'take',
    ]
    const bytes = Uint8Array.of(1, 2, 3, 4)
    const cases = Array.from({ length: actions.length ** 4 }, async (_, trace) => {
      const streams = new Streams()
      const cancel = vi.fn<() => void>()
      const { id } = streams.add(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(empty)
            c.enqueue(bytes.subarray(0, 2))
            c.enqueue(bytes.subarray(2))
            c.close()
          },
          cancel,
        }),
      )
      let position = 0
      let released = false
      let cancellations = 0
      const steps = Array.from(
        { length: 4 },
        (_item, step) => actions[Math.floor(trace / actions.length ** step) % actions.length],
      )
      const expected = steps.map((action) => {
        if (released) return 'Unknown stream'
        if (action === 'stream.used') return json(position > 0)
        if (action === 'stream.part') {
          const start = position
          position = Math.min(bytes.length, position + 3)
          return bytes.slice(start, position)
        }
        if (action === 'stream.read' || action === 'stream.readInto') {
          const start = position
          const count = action === 'stream.readInto' ? 1 : 2 - (position % 2)
          position = Math.min(bytes.length, position + count)
          return bytes.slice(start, position)
        }
        released = true
        if (action === 'take') return bytes.slice(position)
        cancellations = position <= 2 ? 1 : 0
        return empty
      })
      const actual: unknown[] = []
      let nextPart = 2
      const read = async (action: string) => {
        if (action === 'take')
          return new Uint8Array(await new Response(streams.take(id)).arrayBuffer())
        if (action !== 'stream.part') return streams.run(action, id, 1)
        const reply = await streams.run(action, id, 3)
        if (new TextDecoder().decode(reply) === 'null') return empty
        const part = nextPart++
        const result = new Uint8Array(await new Response(streams.take(part)).arrayBuffer())
        expect(reply).toEqual(json({ body: { id: part }, size: result.length }))
        return result
      }
      const act = async (step: number): Promise<void> => {
        if (step === steps.length) return
        const action = steps[step]
        try {
          actual.push(await read(action))
        } catch (error) {
          if (!(error instanceof Error)) throw error
          actual.push(error.message)
        }
        await act(step + 1)
      }
      await act(0)
      expect({ steps, actual }).toEqual({ steps, actual: expected })
      expect(cancel).toHaveBeenCalledTimes(cancellations)
    })
    await Promise.all(cases)
  })

  it('skips a long empty prefix in one read and transfers the remaining bytes without read-ahead', async () => {
    const streams = new Streams()
    const dispatch = vi.spyOn(streams, 'run')
    const prefix = 16_384
    let pulls = 0
    const input = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          if (pulls <= prefix) controller.enqueue(empty)
          else if (pulls === prefix + 1) controller.enqueue(Uint8Array.of(42))
          else {
            controller.enqueue(Uint8Array.of(255, 0))
            controller.close()
          }
        },
      },
      { highWaterMark: 0 },
    )
    const { id } = streams.add(input)
    expect(await streams.run('stream.read', id)).toEqual(Uint8Array.of(42))
    expect(dispatch).toHaveBeenCalledOnce()
    expect(pulls).toBe(prefix + 1)
    expect(input.locked).toBe(true)
    expect(await streams.run('stream.used', id)).toEqual(json(true))
    const response = new Response(streams.take(id))
    expect(await response.arrayBuffer()).toStrictEqual(Uint8Array.of(255, 0).buffer)
    expect(pulls).toBe(prefix + 2)
    expect(input.locked).toBe(false)
  })

  it.each(['eof', 'failure'])(
    'releases the stream at %s after only empty chunks',
    async (outcome) => {
      const streams = new Streams()
      let pulls = 0
      const source = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (++pulls <= 4096) c.enqueue(empty)
            else if (outcome === 'eof') c.close()
            else c.error(new Error('failed after empty prefix'))
          },
        },
        { highWaterMark: 0 },
      )
      const { id } = streams.add(source)
      const read = () =>
        streams
          .run('stream.read', id)
          .catch((error: unknown) => (error instanceof Error ? error.message : error))
      const first = await read()
      expect(first).toEqual(outcome === 'eof' ? empty : 'failed after empty prefix')
      expect(source.locked).toBe(false)
      expect(await read()).toEqual(outcome === 'eof' ? empty : 'Unknown stream')
      expect(pulls).toBe(4097)
    },
  )

  it('transfers the unread suffix to a fresh response and forwards cancellation', async () => {
    const streams = new Streams()
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.of(1))
        c.enqueue(Uint8Array.of(2))
      },
      cancel,
    })
    const { id } = streams.add(source)
    expect(await streams.run('stream.read', id)).toEqual(Uint8Array.of(1))
    const response = new Response(streams.take(id))
    const reader = response.body?.getReader()
    expect((await reader?.read())?.value).toEqual(Uint8Array.of(2))
    await reader?.cancel()
    expect(cancel).toHaveBeenCalledOnce()
    expect(source.locked).toBe(false)
  })

  it.each(['direct', 'transferred'])('releases a failed %s reader', async (mode) => {
    const streams = new Streams()
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.of(1))
      },
      pull(c) {
        c.error(new Error('failed after first chunk'))
      },
    })
    const { id } = streams.add(source)
    expect(await streams.run('stream.read', id)).toEqual(Uint8Array.of(1))
    const read =
      mode === 'direct' ? streams.run('stream.read', id) : streams.take(id).getReader().read()
    await expect(read).rejects.toThrow('failed after first chunk')
    expect(source.locked).toBe(false)
    await expect(streams.run('stream.read', id)).rejects.toThrow('Unknown stream')
  })

  it('refuses to vend an incoming body twice and propagates read failures', async () => {
    const ctx = new Invocation({})
    ctx.request = new Request('https://example.org', { method: 'POST', body: 'once' })
    expect(await runFetchCall('request.body', {}, empty, ctx)).toEqual(json({ id: 1 }))
    await expect(runFetchCall('request.body', {}, empty, ctx)).rejects.toThrow('already consumed')
    const { id } = ctx.streams.add(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('broken'))
        },
      }),
    )
    await expect(ctx.streams.run('stream.read', id)).rejects.toThrow('broken')
  })

  it.each(['GET', 'HEAD'])(
    'rejects both %s body sources without consuming the stream or sending',
    async (method) => {
      const ctx = new Invocation({})
      const fetch = vi.fn<(req: Request) => Response>(() => new Response(null))
      const { id: target } = ctx.save({ fetch })
      const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>())
      const req = await encodeRequest(new Request('https://example.org', { method }))
      const args = { target, redirect: 'manual' }
      await expect(runFetchCall('fetch.stream', { ...args, stream }, req, ctx)).rejects.toThrow(
        /body/iu,
      )
      expect(await ctx.streams.run('stream.used', stream)).toEqual(json(false))
      const buffered = new Uint8Array(req.length + 1)
      buffered.set(req)
      buffered[req.length - 4] = 1
      expect(decodeRequest(buffered).body).toBeNull()
      expect(() => decodeRequest(buffered, 'strict')).toThrow(/body/iu)
      await expect(runFetchCall('fetch.send', args, buffered, ctx)).rejects.toThrow(/body/iu)
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each(['1', null, true, -1, 1.5, Number.NaN])(
    'rejects malformed stream reference %# before sending',
    async (stream) => {
      const ctx = new Invocation({})
      const fetch = vi.fn<() => Response>(() => new Response(null))
      const { id: target } = ctx.save({ fetch })
      const req = await encodeRequest(new Request('https://app/upload', { method: 'POST' }))
      await expect(
        runFetchCall('fetch.stream', { target, stream, redirect: 'manual' }, req, ctx),
      ).rejects.toThrow('Invalid fetch stream')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it('leaves a failed upload with the downstream reader that acquired it', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    let owner: ReadableStreamDefaultReader<Uint8Array> | undefined
    const { id: target } = ctx.save({
      fetch(request: Request) {
        owner = request.body?.getReader()
        throw new Error('destination failed after lock')
      },
    })
    const req = await encodeRequest(new Request('https://app/upload', { method: 'POST' }))
    await expect(
      runFetchCall('fetch.stream', { target, stream, redirect: 'manual' }, req, ctx),
    ).rejects.toThrow('destination failed after lock')
    expect(cancel).not.toHaveBeenCalled()
    await owner?.cancel()
    owner?.releaseLock()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('returns a failed upload while its unconsumed sibling stays readable', async () => {
    const error = new Error('destination failed')
    const ctx = new Invocation({})
    const [upload, sibling] = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(65))
      },
    }).tee()
    const { id: stream } = ctx.streams.add(upload)
    expect(await ctx.streams.run('stream.read', stream)).toEqual(Uint8Array.of(65))
    const { id: target } = ctx.save({ fetch: () => Promise.reject(error) })
    const req = await encodeRequest(new Request('https://app/upload', { method: 'POST' }))
    const reader = sibling.getReader()
    try {
      await expect(
        runFetchCall('fetch.stream', { target, stream, redirect: 'manual' }, req, ctx),
      ).rejects.toBe(error)
      expect(upload.locked).toBe(false)
      expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(65) })
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
  })

  it('cancels transferred uploads when the destination rejects before reading', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    const fetch = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValue(new Error('destination failed'))
    const { id: target } = ctx.save({ fetch })
    const req = await encodeRequest(new Request('https://app/upload', { method: 'POST' }))
    await expect(
      runFetchCall('fetch.stream', { target, stream, redirect: 'manual' }, req, ctx),
    ).rejects.toThrow('destination failed')
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(stream)).toThrow('Unknown stream')
  })

  it.each(['abort', 'redirect'])(
    'releases the response while preserving the %s failure',
    async (stage) => {
      const ctx = new Invocation({})
      const producer = new AbortController()
      const { id: stream } = ctx.streams.add(
        new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        producer.signal,
      )
      const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
      const { id: target } = ctx.save({
        async fetch(request: Request) {
          await request.arrayBuffer()
          if (stage === 'abort') producer.abort(new Error('producer failed'))
          return new Response(new ReadableStream<Uint8Array>({ cancel }), {
            status: stage === 'abort' ? 200 : 302,
          })
        },
      })
      const req = await encodeRequest(new Request('https://app/upload', { method: 'POST' }))
      await expect(
        runFetchCall('fetch.stream', { target, stream, redirect: 'error' }, req, ctx),
      ).rejects.toThrow(stage === 'abort' ? 'producer failed' : 'Unexpected redirect')
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it('removes and cancels a response stream when the response head cannot be encoded', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const response = new Response(new ReadableStream({ cancel }))
    vi.spyOn(response, 'headers', 'get').mockImplementation(() => {
      throw new Error('unavailable headers')
    })
    const { id: target } = ctx.save({ fetch: () => response })
    const req = await encodeRequest(new Request('https://app/'))
    await expect(
      runFetchCall('fetch.stream', { target, redirect: 'manual' }, req, ctx),
    ).rejects.toThrow('unavailable headers')
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('rejects unknown response encoding before taking a request body', async () => {
    const ctx = new Invocation({})
    const fetch = vi.fn<() => Promise<Response>>()
    const target = ctx.save({ fetch }).id
    const source = new ReadableStream<Uint8Array>()
    const stream = ctx.streams.add(source).id
    const req = await encodeRequest(new Request('https://example.com/', { method: 'POST' }))
    const args = { target, stream, redirect: 'follow', encode_response_body: 'gzip' }
    await expect(runFetchCall('fetch.stream', args, req, ctx)).rejects.toThrow(
      'Invalid response body encoding',
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(ctx.streams.take(stream)).toBe(source)
  })

  it('forwards redirect policy and fails on redirects in error mode', async () => {
    const ctx = new Invocation({})
    const fetch = vi.fn<(req: Request) => Response>((req) =>
      Response.redirect('https://example.org/' + req.redirect),
    )
    const { id: target } = ctx.save({ fetch })
    const req = await encodeRequest(new Request('https://example.org/start'))
    const send = async (redirect: string) =>
      decodeResponse(await runFetchCall('fetch.send', { target, redirect }, req, ctx))
    expect((await send('manual')).headers.get('location')).toBe('https://example.org/manual')
    expect((await send('follow')).headers.get('location')).toBe('https://example.org/follow')
    await expect(send('error')).rejects.toThrow('Unexpected redirect')
    fetch.mockReturnValueOnce(new Response(null, { status: 302 }))
    await expect(send('error')).rejects.toThrow('Unexpected redirect')
    await expect(send('invalid')).rejects.toThrow('Invalid redirect')
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})

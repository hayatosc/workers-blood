import {
  createExecutionContext,
  createScheduledController,
  introspectWorkflowInstance,
  reset,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import worker from './worker.ts'
import mod from './app.wasm'
import { createPagesFunction } from '../../../js/worker.ts'
import { upgradeWebSocket } from '../../../js/websocket.ts'
import { Sockets } from '../../../js/sockets.ts'
import { htmlAttribute, htmlText, rewriteHtml } from '../../../js/html.ts'
import { Invocation, isRecord, json, Streams } from '../../../js/invocation.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(reset)

const PIPELINE_MAX_BYTES = 5_000_000
const head = (path: string) => new Request(`https://app${path}`, { method: 'HEAD' })
const taskRequest = (body: string | ReadableStream<Uint8Array>) =>
  new Request('https://app/task', { method: 'POST', body })

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

const timedFetch = (fetch: (request: Request) => Response | Promise<Response>) =>
  worker.fetch(new Request('https://app/timed'), { SERVICE: { fetch } })

const sendJson = (fetch: (req: Request) => Promise<Response> | Response) =>
  worker.fetch(new Request('https://app/service-json'), { SERVICE: { fetch } })

const readEvents = (body: ReadableStream<Uint8Array>) =>
  worker.fetch(new Request('https://app/sse/read', { method: 'POST', body }), {})

const readEventLog = (body: ReadableStream<Uint8Array> | string) =>
  worker.fetch(new Request('https://app/event-log', { method: 'POST', body }), {})

it('drives std.sys.Clock wall time, local offset and sleep in workerd', async () => {
  const before = Date.now()
  const response = await call('/clock')
  const after = Date.now()
  expect(response.status).toBe(200)
  const wall = Date.parse(await response.text())
  expect(wall).toBeGreaterThanOrEqual(before)
  expect(wall).toBeLessThanOrEqual(after)
  expect(response.headers.get('x-wall-ns')).toBe(String(BigInt(wall) * 1_000_000n))
  expect(Number(response.headers.get('x-elapsed-ns'))).toBeGreaterThanOrEqual(3_000_000)
  expect(response.headers.get('x-offset')).toBe(String(-60 * new Date(-1).getTimezoneOffset()))
})

it('filters std.Log events below the configured level on workerd', async () => {
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    const response = await worker.fetch(new Request('https://app/logs'), {})
    expect(response.status).toBe(204)
    expect(debug).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledExactlyOnceWith({
      level: 'info',
      message: 'found 茶',
      fields: { cached: true, name: '茶', id: '18446744073709551615' },
    })
    expect(warn).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledOnce()
  } finally {
    debug.mockRestore()
    info.mockRestore()
    warn.mockRestore()
    error.mockRestore()
  }
})

async function measuredReads(read: () => Promise<Response>) {
  const dispatch = vi.spyOn(Streams.prototype, 'run')
  try {
    const response = await read()
    const sizes = dispatch.mock.settledResults
      .filter((_result, i) => dispatch.mock.calls[i][0].startsWith('stream.read'))
      .map((result) => {
        if (result.type !== 'fulfilled') throw new Error('Read did not complete')
        return result.value.byteLength
      })
    return { response, sizes }
  } finally {
    dispatch.mockRestore()
  }
}

it.each([
  {
    format: 'NDJSON',
    prefix: '{"name":"end","sequence":1}\n',
    read: readEventLog,
    status: 200,
    expected: '1 1 false',
  },
  { format: 'SSE', prefix: 'data: [DONE]\n\n', read: readEvents, status: 200, expected: '[]' },
  {
    format: 'rejected NDJSON',
    prefix: '{"name":"start","sequence":0}\n{"name":"reject","sequence":1}\n',
    read: readEventLog,
    status: 409,
    expected: 'rejected 1',
  },
  {
    format: 'rejected SSE',
    prefix: 'data: first\n\nevent: reject\ndata: second\n\n',
    read: readEvents,
    status: 409,
    expected: 'rejected 1',
  },
])(
  'stops $format before copying the remaining megabyte into Wasm',
  async ({ prefix, read, status, expected }) => {
    const bytes = new Uint8Array(1024 * 1024)
    bytes.set(new TextEncoder().encode(prefix))
    const cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    if (status === 409) cancel.mockRejectedValueOnce(new Error('cleanup failed'))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
      },
      cancel,
    })
    const { response, sizes } = await measuredReads(() => read(body))
    expect(response.status).toBe(status)
    expect(await response.text()).toBe(expected)
    expect(body.locked).toBe(false)
    expect(sizes).toEqual([8192])
    expect(cancel).toHaveBeenCalledOnce()
  },
)

it.each([
  {
    format: 'NDJSON',
    prefix: '{"name":"first","sequence":1}\n{"name":',
    read: readEventLog,
    status: 408,
  },
  { format: 'SSE', prefix: 'data: first\n\ndata: sec', read: readEvents, status: 408 },
  {
    format: 'JSON',
    prefix: '["item"]',
    status: 408,
    read: (body: ReadableStream<Uint8Array>) =>
      worker.fetch(new Request('https://app/revisions', { method: 'POST', body }), {}),
  },
  {
    format: 'upstream body',
    prefix: 'tea!',
    status: 504,
    read: (body: ReadableStream<Uint8Array>) =>
      worker.fetch(new Request('https://app/stream?preview=stream'), {
        SERVICE: { fetch: () => new Response(body) },
      }),
  },
])('cancels a stalled $format stream after a partial read', async ({ prefix, read, status }) => {
  const cancel = vi.fn<(reason: unknown) => void>()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix))
    },
    cancel,
  })
  const response = await read(body)
  expect(response.status).toBe(status)
  expect(await response.text()).toContain('timed out')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'TimeoutError' }))
  expect(body.locked).toBe(false)
})

it('retains UTF-8 sequences and stream offsets across the reusable buffer boundary', async () => {
  const jsonPrefix = ' '.repeat(8182) + '{"name":"茶","sequence":1}\n'
  const response = await readEventLog(jsonPrefix + '{"name":false,"sequence":2}')
  expect(response.status).toBe(422)
  expect(await response.text()).toBe(`schema at ${new TextEncoder().encode(jsonPrefix).length + 8}`)
  const sse = ':' + ' '.repeat(8183) + '\ndata: 茶\n\n'
  const { body } = new Response(sse)
  if (!body) throw new TypeError('Missing SSE body')
  const event = await readEvents(body)
  expect(await event.json()).toEqual(['message::茶'])
})

it('propagates the incoming abort through Blood to the subrequest and skips a canceled request', async () => {
  const client = new AbortController()
  const request = () => new Request('https://app/disconnect', { signal: client.signal })
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<AbortSignal>()
  const fetch = vi.fn<(request: Request) => Promise<Response>>((outbound) => {
    started.resolve(outbound.signal)
    return pending.promise
  })
  const bindings = { SERVICE: { fetch } }
  const result = worker.fetch(request(), bindings)
  const signal = await started.promise
  expect(signal.aborted).toBe(false)
  client.abort()
  expect((await result).status).toBe(499)
  expect(signal.aborted).toBe(true)
  pending.resolve(new Response('late'))
  expect((await worker.fetch(request(), bindings)).status).toBe(499)
  expect(fetch).toHaveBeenCalledOnce()
})

it('enforces a Blood fetch timeout while waiting for headers or a buffered response body', async () => {
  const pending = Promise.withResolvers<Response>()
  const stalled = vi.fn<(request: Request) => Promise<Response>>().mockReturnValue(pending.promise)
  expect((await timedFetch(stalled)).status).toBe(504)
  expect(stalled.mock.calls[0][0].signal.aborted).toBe(true)
  pending.resolve(new Response(null))
  const cancel = vi.fn<() => void>()
  const slow = await timedFetch(() => new Response(new ReadableStream<Uint8Array>({ cancel })))
  expect(slow.status).toBe(504)
  expect(cancel).toHaveBeenCalledOnce()
  const data = Uint8Array.from({ length: 8192 }, (_, i) => i % 256)
  const fast = await timedFetch(() => new Response(data, { status: 201 }))
  expect(fast.status).toBe(201)
  expect(new Uint8Array(await fast.arrayBuffer())).toEqual(data)
})

it('defaults to a canonical absolute 302 redirect', async () => {
  const response = await worker.fetch(new Request('https://app/legacy'), env)
  expect(response.status).toBe(302)
  expect(response.headers.get('Location')).toBe('https://example.com/')
})

it('resolves a relative post-redirect-get destination like the Workers URL API', async () => {
  const url = 'https://app/legacy/order?old=1'
  const response = await worker.fetch(new Request(url, { method: 'POST' }), env)
  const target = new URL('../orders/茶?view=full page#details', url)
  const expected = Response.redirect(target.href, 303)
  expect(response.status).toBe(expected.status)
  expect(response.headers.get('Location')).toBe(expected.headers.get('Location'))
  expect(response.headers.has('Content-Type')).toBe(false)
  expect(await response.text()).toBe('')
})

it('reads directly seeded KV bindings inside @derive(http.Api)', async () => {
  await env.KV.put('note', 'from-vitest-kv')
  const hit = await call('/kv/note')
  expect(hit.status).toBe(200)
  expect(await hit.text()).toBe('from-vitest-kv')

  expect((await call('/kv/missing')).status).toBe(404)
})

const lookup = (key: string, options: string) =>
  worker.fetch(new Request(`https://app/api-client?key=${encodeURIComponent(key)}${options}`), {
    SERVICE: exports.default,
  })

it.each(['', '&stream=1'])(
  'calls the generated HTTP client through a service binding into the generated KV app %s',
  async (options) => {
    await env.KV.put('日本 茶', '煎茶')
    const hit = await lookup('日本 茶', options)
    expect(hit.status).toBe(200)
    expect(await hit.text()).toBe('煎茶')
    const miss = await lookup('absent', options)
    expect(miss.status).toBe(404)
    expect(await miss.text()).toBe('missing key')
  },
)

const streamClient = (mode: string, fetch: (request: Request) => Response | Promise<Response>) =>
  worker.fetch(new Request(`https://app/api-stream?mode=${mode}`), { SERVICE: { fetch } })

describe('StreamCall', () => {
  it('sends binary bytes across the Wasm boundary without decoding them as text', async () => {
    const send = vi.fn<(request: Request) => Response>(() => new Response(null, { status: 204 }))
    const response = await streamClient('binary', send)
    expect(response.status).toBe(204)
    const bytes = await send.mock.calls[0][0].bytes()
    expect(bytes).toHaveLength(1_048_577)
    expect(bytes.every((byte) => byte === 255)).toBe(true)
  })

  it('sends a typed body and drains an exact-size reply through bounded reads', async () => {
    const bytes = Uint8Array.from({ length: 65537 }, (_, i) => i % 251)
    const send = vi.fn<(request: Request) => Response>(() => new Response(bytes, { status: 201 }))
    const { response, sizes } = await measuredReads(() => streamClient('full', send))
    expect(send).toHaveBeenCalledOnce()
    const [request] = send.mock.calls[0]
    expect(request.method).toBe('POST')
    expect(request.url).toBe('https://internal/data')
    expect(request.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await request.text()).toBe('茶')
    expect(response.status).toBe(201)
    expect(await response.arrayBuffer()).toEqual(bytes.buffer)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(16384)
    expect(sizes.at(-1)).toBe(0)
  })

  it.each([
    { mode: 'prefix', size: 4, status: 200, text: 'DATA' },
    { mode: 'limit', size: 17, status: 413, text: '17/16' },
  ])('cancels after $size bytes in $mode mode', async ({ mode, size, status, text }) => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new Uint8Array(1024 * 1024)
        bytes.set(new TextEncoder().encode('DATA'))
        controller.enqueue(bytes)
      },
      cancel,
    })
    const { response, sizes } = await measuredReads(() =>
      streamClient(mode, () => new Response(body)),
    )
    expect(response.status).toBe(status)
    expect(await response.arrayBuffer()).toEqual(new TextEncoder().encode(text).buffer)
    expect(sizes).toEqual([size])
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('returns an empty response without trying to read', async () => {
    const { response, sizes } = await measuredReads(() =>
      streamClient('full', () => new Response(null, { status: 204 })),
    )
    expect(response.status).toBe(204)
    expect(sizes).toEqual([])
  })

  it.each(['limit', 'expired'])(
    'returns the %s error before stalled cleanup finishes',
    async (mode) => {
      const cleanup = Promise.withResolvers<void>()
      const cancel = vi.fn<() => Promise<void>>(() => cleanup.promise)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(32))
        },
        cancel,
      })
      try {
        const response = await streamClient(mode, () => new Response(body))
        expect(response.status).toBe(mode === 'limit' ? 413 : 504)
        expect(cancel).toHaveBeenCalledOnce()
        expect(body.locked).toBe(false)
      } finally {
        cleanup.resolve()
      }
    },
  )

  it('reports response header timeouts separately from body timeouts', async () => {
    const response = await streamClient('headers', () => new Promise<Response>(() => {}))
    expect(response.status).toBe(504)
    expect(await response.text()).toBe('TimeoutPhase.Header')
  })

  it.each([
    { mode: 'idle', phase: 'Idle' },
    { mode: 'total', phase: 'Total' },
    { mode: 'expired', phase: 'Total' },
  ])('reports the $mode deadline and closes the stream', async ({ mode, phase }) => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const response = await streamClient(mode, () => new Response(body))
    expect(response.status).toBe(504)
    expect(await response.text()).toBe(`TimeoutPhase.${phase}`)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('keeps a failed body distinct from an upstream connection failure', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('read failed'))
      },
    })
    const response = await streamClient('full', () => new Response(body))
    expect(response.status).toBe(502)
    expect(await response.text()).toBe('body')
    expect(body.locked).toBe(false)
    const failure = await streamClient('full', () => Promise.reject(new Error('offline')))
    expect(await failure.text()).toBe('upstream')
  })
})

it('stores JSON and KV metadata together and reads every digit of a u64 in Blood', async () => {
  const body = '{"version":18446744073709551615}'
  const saved = await call('/revisions', { method: 'PUT', body })
  expect(saved.status).toBe(204)
  const row = await env.KV.getWithMetadata('note:a', 'arrayBuffer')
  expect(row.value).toEqual(new TextEncoder().encode(body).buffer)
  expect(row.metadata).toEqual({ title: 'Draft' })
  const result = await call('/revisions')
  expect(await result.text()).toBe(`{"value":${body},"metadata":{"title":"Draft"}}`)
  expect((await call('/revisions?key=missing')).status).toBe(404)
})

it('keeps a stored JSON null distinct from a KV miss in ordered metadata batches', async () => {
  await env.KV.put('a', 'null', { metadata: { title: 'Empty' } })
  await env.KV.put('b', '{"version":3}')
  const body = JSON.stringify(['a', 'missing', 'b', 'a'])
  const response = await call('/revisions', { method: 'POST', body })
  const empty = { value: null, metadata: { title: 'Empty' } }
  expect(await response.json()).toEqual([
    empty,
    null,
    { value: { version: 3 }, metadata: null },
    empty,
  ])
  const stored = await call('/revisions?key=a')
  expect(await stored.json()).toEqual(empty)
})

it('fails malformed JSON after one KV bulk read with metadata and a cache TTL', async () => {
  const keys = ['a', 'b', 'a']
  const getWithMetadata = vi.fn<() => Promise<unknown>>().mockResolvedValue(
    new Map([
      ['a', { value: '{"version":1}', metadata: null }],
      ['b', { value: '{"version":false}', metadata: null }],
    ]),
  )
  const unused = vi.fn<() => void>()
  const KV = { getWithMetadata, get: unused, put: unused, list: unused, delete: unused }
  const request = new Request('https://app/revisions', {
    method: 'POST',
    body: JSON.stringify(keys),
  })
  const response = await worker.fetch(request, { KV })
  expect(response.status).toBe(422)
  expect(getWithMetadata).toHaveBeenCalledExactlyOnceWith(keys, { type: 'text', cacheTtl: 60 })
  expect(unused).not.toHaveBeenCalled()
})

it('reads KV metadata across pages without fetching the underlying values', async () => {
  await env.KV.put('note:a', 'A', { metadata: { title: '和菓子' } })
  await env.KV.put('note:b', 'B')
  await env.KV.put('other:c', 'C')
  const response = await call('/kv')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual([
    { name: 'note:a', metadata: { title: '和菓子' }, expiration: 0 },
    { name: 'note:b', metadata: null, expiration: 0 },
  ])
})

it('keeps KV filters through an empty page and stops on metadata decoding failure', async () => {
  const list = vi
    .fn<(options: unknown) => Promise<unknown>>()
    .mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'a+/=' })
    .mockResolvedValueOnce({
      keys: [{ name: 'note:a', metadata: { title: 1 } }],
      list_complete: false,
      cursor: 'next',
    })
  const unused = vi.fn<() => void>()
  const KV = { get: unused, put: unused, delete: unused, list }
  const response = await worker.fetch(new Request('https://app/kv'), { KV })
  expect(response.status).toBe(500)
  expect(list.mock.calls).toEqual([
    [{ prefix: 'note:', limit: 1 }],
    [{ prefix: 'note:', limit: 1, cursor: 'a+/=' }],
  ])
  expect(unused).not.toHaveBeenCalled()
})

async function openWebSocket() {
  const response = await call('/ws', { headers: { upgrade: 'websocket' } })
  const socket = response.webSocket
  if (!socket) throw new Error(`Missing client: ${response.status}`)
  socket.binaryType = 'arraybuffer'
  const received: unknown[] = []
  const closed = Promise.withResolvers<CloseEvent>()
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    received.push(event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data)
  })
  socket.addEventListener('close', (event) => closed.resolve(event))
  socket.addEventListener('error', (event) => closed.reject(event))
  socket.accept()
  return { socket, received, closed: closed.promise }
}

const workflowRequest = (binding: unknown, query: string, method = 'POST') =>
  worker.fetch(new Request(`https://app/workflow?${query}`, { method }), { GREETINGS: binding })

const workflowStatus = async (id: string) => {
  const result: unknown = await (await call(`/workflow?id=${id}`)).json()
  return result
}

const gif = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='), (c) =>
  c.charCodeAt(0),
)

describe('Stream video library on workerd', () => {
  it('creates a watermark from a streamed image and reads it by id before deletion', async () => {
    const url = '/videos?view=watermarks'
    expect(await (await call(url)).json()).toEqual([])
    const { response, sizes } = await measuredReads(() =>
      call(url, { method: 'POST', body: gif, headers: { 'content-type': 'image/gif' } }),
    )
    expect(response.status).toBe(201)
    expect(sizes).toEqual([])
    const mark: unknown = await response.json()
    expect(mark).toMatchObject({
      name: '茶屋',
      size: gif.byteLength,
      opacity: 0.75,
      padding: 0,
      scale: 0.125,
      position: 'lowerLeft',
      downloadedFrom: null,
    })
    if (!isRecord(mark) || typeof mark.id !== 'string') throw new TypeError('Missing watermark id')
    const single = `${url}&id=${mark.id}`
    expect(await (await call(single)).json()).toEqual(mark)
    expect(await (await call(url)).json()).toEqual([mark])
    expect((await call(single, { method: 'DELETE' })).status).toBe(204)
    expect(await (await call(url)).json()).toEqual([])
  })

  it('reads a video by id and lists it at an inclusive timestamp boundary', async () => {
    const meta = { title: 'お茶', series: 'season 2' }
    const video = await env.STREAM.upload(new Blob(['video']).stream(), { meta })
    const details = await call(`/videos?id=${video.id}`)
    expect(details.status).toBe(200)
    const item: unknown = await details.json()
    expect(item).toMatchObject({
      id: video.id,
      meta,
      readyToStream: true,
      created: video.created,
      size: 5,
      status: { state: 'ready' },
    })
    expect(item).toHaveProperty('hlsPlaybackUrl', expect.stringContaining(video.id))
    expect(item).toHaveProperty('dashPlaybackUrl', expect.stringContaining(video.id))
    const time = encodeURIComponent(video.created)
    expect(await (await call(`/videos?after=${time}`)).json()).toEqual([item])
    expect(await (await call(`/videos?before=${time}`)).json()).toEqual([])
  })

  it('patches only supplied fields, clears a deletion schedule and removes the video', async () => {
    const { id } = await env.STREAM.upload(new Blob(['lesson']).stream(), {
      meta: { title: 'old' },
      creator: 'a',
      allowedOrigins: ['media.example'],
      thumbnailTimestampPct: 0.5,
    })
    const url = `/videos?id=${id}`
    const patch = async (query: string) => {
      const response = await call(url + query, { method: 'PATCH' })
      expect(response.status).toBe(200)
      const result: unknown = await response.json()
      return result
    }
    const scheduledDeletion = '2099-12-31T00:00:00Z'
    expect(await patch('&deleteAt=' + encodeURIComponent(scheduledDeletion))).toMatchObject({
      scheduledDeletion,
      meta: { title: 'old' },
      thumbnailTimestampPct: 0.5,
    })
    expect(await patch('')).toMatchObject({
      id,
      scheduledDeletion,
      creator: 'a',
      meta: { title: '煎茶' },
      thumbnailTimestampPct: 0,
      allowedOrigins: ['media.example'],
    })
    const cleared = await patch('&clear=1')
    expect(cleared).toMatchObject({ id, creator: 'a', scheduledDeletion: null, allowedOrigins: [] })
    expect(cleared).toHaveProperty('meta', {})
    expect(await (await call(url)).json()).toEqual(cleared)
    expect((await call(url, { method: 'DELETE' })).status).toBe(204)
    expect(await (await call('/videos')).json()).toEqual([])
  })

  it('creates a new clip with a duration and source reference while keeping the source', async () => {
    const { id } = await env.STREAM.upload(new Blob(['lecture']).stream(), {
      meta: { title: '講義' },
    })
    const source = `/videos?id=${id}`
    const response = await call(`${source}&start=7&end=23`, { method: 'POST' })
    expect(response.status).toBe(201)
    const clip: unknown = await response.json()
    expect(clip).toMatchObject({ clippedFromId: id, duration: 16 })
    if (!isRecord(clip) || typeof clip.id !== 'string') throw new TypeError('Missing clip id')
    expect(clip.id).not.toBe(id)
    expect(await (await call(`/videos?id=${clip.id}`)).json()).toEqual(clip)
    expect(await (await call(source)).json()).toMatchObject({
      id,
      clippedFromId: null,
      meta: { title: '講義' },
    })
  })

  it('uploads, filters, reads and deletes a WebVTT track through Blood', async () => {
    const { id } = await env.STREAM.upload(new Blob(['lesson']).stream(), { meta: {} })
    const url = `/videos?id=${id}`
    const tracks = `${url}&view=captions`
    expect(await (await call(tracks)).json()).toEqual([])
    const text = `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n${'お茶'.repeat(24_000)}\n`
    const track = `${url}&caption=ja`
    const { response: created, sizes } = await measuredReads(() =>
      call(track, { method: 'PUT', body: text, headers: { 'content-type': 'text/vtt' } }),
    )
    expect(created.status).toBe(201)
    expect(sizes).toEqual([])
    const uploaded: unknown = await created.json()
    expect(uploaded).toMatchObject({ language: 'ja', generated: false, status: 'ready' })
    const listed: unknown = await (await call(tracks)).json()
    expect(listed).toEqual([uploaded])
    expect(await (await call(`${tracks}&language=ja`)).json()).toEqual(listed)
    expect(await (await call(`${tracks}&language=en`)).json()).toEqual([])
    const response = await call(track)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(await response.text()).toBe(text)
    expect((await call(track, { method: 'DELETE' })).status).toBe(204)
    expect(await (await call(tracks)).json()).toEqual([])
  })

  it('requests caption generation and reads the local track state', async () => {
    const { id } = await env.STREAM.upload(new Blob(['lesson']).stream(), { meta: {} })
    const url = `/videos?id=${id}`
    const generated = await call(`${url}&caption=pt-BR`, { method: 'POST' })
    expect(generated.status).toBe(202)
    const track: unknown = await generated.json()
    expect(track).toMatchObject({ language: 'pt-BR', generated: true, status: 'ready' })
    expect(await (await call(`${url}&view=captions`)).json()).toEqual([track])
  })

  it('generates and removes video and audio downloads independently', async () => {
    const { id } = await env.STREAM.upload(new Blob(['lesson']).stream(), { meta: {} })
    const url = `/videos?id=${id}&view=downloads`
    expect(await (await call(url)).json()).toEqual({})
    const ready = { status: 'ready', percentComplete: 100 }
    const audio = `${url}&audio=1`
    expect(await (await call(audio, { method: 'POST' })).json()).toEqual({ audio: ready })
    expect(await (await call(url)).json()).toEqual({ audio: ready })
    expect(await (await call(url, { method: 'POST' })).json()).toEqual({
      default: ready,
      audio: ready,
    })
    expect(await (await call(url)).json()).toEqual({ default: ready, audio: ready })
    expect((await call(url, { method: 'DELETE' })).status).toBe(204)
    expect(await (await call(url)).json()).toEqual({ audio: ready })
    expect((await call(audio, { method: 'DELETE' })).status).toBe(204)
    expect(await (await call(url)).json()).toEqual({})
    expect((await call(`/videos?id=${id}`)).status).toBe(200)
  })

  it('keeps structured service errors separate from an unavailable binding', async () => {
    const problem = Object.assign(new Error('missing video'), {
      name: 'NotFoundError',
      code: 10003,
      statusCode: 404,
    })
    const details = vi.fn<() => Promise<unknown>>().mockRejectedValue(problem)
    const request = new Request('https://app/videos?id=missing')
    const response = await worker.fetch(request, { STREAM: { video: () => ({ details }) } })
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('NotFoundError')
    expect((await worker.fetch(request, {})).status).toBe(500)
  })
})

describe('Browser Run on workerd', () => {
  const page = '<article>茶と🍵</article>'
  const readPage = (format: string, quickAction: () => Promise<Response>) =>
    worker.fetch(new Request('https://app/render?text=' + format, { method: 'POST', body: page }), {
      BROWSER: { quickAction },
    })

  it.each([
    ['content', page],
    ['markdown', '# 茶と🍵'],
    ['markdown', ''],
  ])(
    'reads %s text without treating the origin status as a binding failure %#',
    async (format, text) => {
      const meta = { status: 404, title: 'Moved', finalUrl: 'https://example.org/page' }
      const quickAction = vi.fn<() => Promise<Response>>().mockResolvedValue(
        Response.json({
          success: true,
          result: text,
          meta: { ...meta, headers: { foo: 'bar' } },
        }),
      )
      const result = await readPage(format, quickAction)
      expect(quickAction).toHaveBeenCalledExactlyOnceWith(format, { html: page })
      expect(result.status).toBe(200)
      expect(await result.json()).toEqual({ text, meta })
    },
  )

  it.each([{ role: 'heading', name: '緑茶', level: 1 }, null])(
    'retains the browser accessibility subtree including an unmatched root %#',
    async (root) => {
      const meta = { title: 'Tea shop' }
      const quickAction = vi
        .fn<() => Promise<Response>>()
        .mockResolvedValue(
          Response.json({ success: true, result: { accessibilityTree: root }, meta }),
        )
      const response = await readPage('accessibility', quickAction)
      expect(quickAction).toHaveBeenCalledExactlyOnceWith('accessibilityTree', {
        html: page,
        root: '#tea',
        interestingOnly: true,
      })
      expect(await response.json()).toEqual({ root, meta })
    },
  )

  it('requests structured data using the same Blood type that decodes the result', async () => {
    const value = { name: '緑茶', priceYen: 480, tags: ['茶', '新茶'] }
    const meta = { title: 'Tea shop' }
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(Response.json({ success: true, result: value, meta }))
    const response = await readPage('json', quickAction)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('json', {
      html: page,
      prompt: 'Read the product',
      response_format: {
        type: 'json_schema',
        json_schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            priceYen: { type: 'integer', minimum: 0, maximum: 4294967295 },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['name', 'priceYen', 'tags'],
        },
      },
    })
    expect(await response.json()).toEqual({ value, meta })
  })

  it('captures text, an image and the accessibility tree in one browser call', async () => {
    const accessibilityTree = { role: 'RootWebArea', children: [{ role: 'heading', name: '茶' }] }
    const result = { content: page, markdown: '# 茶', screenshot: 'AP8B', accessibilityTree }
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(Response.json({ success: true, result, meta: { title: 'Tea' } }))
    const response = await readPage('snapshot', quickAction)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('snapshot', {
      html: page,
      formats: ['content', 'markdown', 'accessibilityTree', 'screenshot'],
      viewport: { width: 320, height: 180 },
      screenshotOptions: { type: 'png' },
    })
    expect(await response.json()).toMatchObject({
      content: page,
      markdown: '# 茶',
      screenshot: [0, 255, 1],
      accessibility_tree: accessibilityTree,
      meta: { title: 'Tea' },
    })
  })

  it('combines PDF, links, selectors and structured extraction without separate requests', async () => {
    const links = ['https://example.org/tea']
    const scrape = [{ selector: 'p', results: [] }]
    const extracted = { title: 'Tea' }
    const quickAction = vi.fn<() => Promise<Response>>().mockResolvedValue(
      Response.json({
        success: true,
        result: { pdf: 'JVBERg==', links, scrape, json: extracted },
      }),
    )
    const response = await readPage('archive', quickAction)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('snapshot', {
      html: page,
      formats: ['pdf', 'links', 'scrape', 'json'],
      pdfOptions: { format: 'a4' },
      visibleLinksOnly: true,
      elements: [{ selector: 'p' }],
      prompt: 'Extract the title',
    })
    expect(await response.json()).toMatchObject({
      pdf: [37, 80, 68, 70],
      links,
      scrape,
      json: extracted,
    })
  })

  it('reads rendered matches and distinguishes missing dimensions from hidden elements', async () => {
    const selectors = ['.price', 'svg text', 'li']
    const item = {
      attributes: [{ name: 'class', value: 'price' }],
      html: '¥500',
      left: -2.5,
      top: 4,
    }
    const elements = [
      [{ ...item, text: '', width: 0, height: 0 }],
      [{ attributes: [], html: '茶', left: 5, top: 2.75 }],
      [],
    ]
    const groups = selectors.map((selector, i) => ({ selector, results: elements[i] }))
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(Response.json({ success: true, result: groups }))
    const response = await readPage('scrape', quickAction)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('scrape', {
      html: page,
      elements: selectors.map((selector) => ({ selector })),
    })
    expect(await response.json()).toEqual({ groups, meta: null })
  })

  it('returns filtered links in order alongside the page metadata', async () => {
    const links = ['https://example.org/茶', '/relative', '#details']
    const meta = { finalUrl: 'https://example.org/tea' }
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(Response.json({ success: true, result: links, meta }))
    const response = await readPage('links', quickAction)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('links', {
      html: page,
      visibleLinksOnly: true,
      excludeExternalLinks: true,
    })
    expect(await response.json()).toEqual({ links, meta })
  })

  it('preserves the Browser Run status and error list without requiring a JSON error page', async () => {
    const errors = [{ code: 2012, message: 'Conversion failed' }]
    const invalid = await readPage('markdown', () =>
      Promise.resolve(Response.json({ success: false, errors }, { status: 422 })),
    )
    expect(invalid.status).toBe(422)
    expect(await invalid.json()).toEqual(errors)
    const issue = { code: 'too_small', message: 'Missing html', path: ['html'] }
    const rejected = await readPage('content', () =>
      Promise.resolve(Response.json({ success: false, errors: [issue] }, { status: 400 })),
    )
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toEqual([
      { code: null, code_name: 'too_small', message: 'Missing html' },
    ])
    const offline = await readPage('content', () =>
      Promise.resolve(new Response('offline', { status: 503 })),
    )
    expect(offline.status).toBe(503)
    expect(await offline.json()).toEqual([])
  })

  it.each([
    [8193, 413],
    [1, 504],
  ])('cancels a browser response after %i bytes with status %i', async (count, status) => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(count))
      },
      cancel,
    })
    const result = await readPage('markdown', () => Promise.resolve(new Response(body)))
    expect(result.status).toBe(status)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it.each([
    ['viewport', { screenshotOptions: { type: 'png' } }],
    ['card', { selector: '#card', screenshotOptions: { type: 'webp', quality: 93 } }],
    ['full', { screenshotOptions: { type: 'jpeg', quality: 0, fullPage: true } }],
  ])(
    'passes the %s capture settings through Blood and streams the image',
    async (image, settings) => {
      const html = '<section id="card">🍵</section>'
      const type = 'image/' + settings.screenshotOptions.type
      const bytes = Uint8Array.of(0, 255, 128, 0)
      const quickAction = vi
        .fn<() => Promise<Response>>()
        .mockResolvedValue(new Response(bytes, { headers: { 'content-type': type } }))
      const request = new Request('https://app/render?image=' + image, {
        method: 'POST',
        body: html,
      })
      const response = await worker.fetch(request, { BROWSER: { quickAction } })
      expect(quickAction).toHaveBeenCalledExactlyOnceWith('screenshot', {
        html,
        viewport: { width: 320, height: 180 },
        ...settings,
      })
      expect(response.headers.get('content-type')).toBe(type)
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    },
  )

  it('streams a rendered PDF before the browser finishes producing the document', async () => {
    const html = '\uFEFF<h1>茶と🍵</h1><div title="x\ny">' + 'a'.repeat(8192) + '</div>'
    const output = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const stream = new ReadableStream<Uint8Array>({ start: output.resolve })
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(new Response(stream, { headers: { 'content-type': 'application/pdf' } }))
    const response = await worker.fetch(
      new Request('https://app/render', { method: 'POST', body: html }),
      {
        BROWSER: { quickAction },
      },
    )
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('pdf', {
      html,
      pdfOptions: { format: 'a4', landscape: false, printBackground: true, scale: 0.75 },
    })
    expect(response.headers.get('content-type')).toBe('application/pdf')
    const controller = await output.promise
    controller.enqueue(Uint8Array.of(37, 80, 68, 70))
    controller.enqueue(Uint8Array.of(255, 0))
    controller.close()
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      Uint8Array.of(37, 80, 68, 70, 255, 0),
    )
  })

  it('validates page URLs in Blood and forwards the binding response unchanged', async () => {
    const quickAction = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(
        Response.json({ success: false }, { status: 429, headers: { 'retry-after': '12' } }),
      )
    const render = (url: string) =>
      worker.fetch(new Request('https://app/render?url=' + encodeURIComponent(url)), {
        BROWSER: { quickAction },
      })
    expect((await render('/relative')).status).toBe(500)
    expect(quickAction).not.toHaveBeenCalled()
    const url = 'https://example.com/report?q=茶&name=1'
    const response = await render(url)
    expect(quickAction).toHaveBeenCalledExactlyOnceWith('pdf', { url, pdfOptions: {} })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('12')
    expect(await response.json()).toEqual({ success: false })
  })
})

describe('HTMLRewriter streams on workerd', () => {
  it.each([
    ['<p>other</p>', null],
    ['<article></article><article>later</article>', ''],
    ['<article> 茶 <b>葉</b> &amp; 水<!-- hidden --></article>', ' 茶 葉 &amp; 水'],
    ['<article>a<article>b</article>c</article><article>d</article>', 'abc'],
    ['<article>open <i>tag', 'open tag'],
  ])('collects text chunks of just the first matching element in %s', async (body, expected) => {
    const response = await call('/excerpt', { method: 'POST', body })
    expect(response.status).toBe(200)
    expect(await response.json()).toBe(expected)
  })

  it('returns an empty string for a matching element with no end tag', async () => {
    const response = await call('/excerpt?selector=img', { method: 'POST', body: '<img>other' })
    expect(await response.json()).toBe('')
  })

  it('counts complete UTF-8 characters across long HTML text nodes', async () => {
    const first = '水'.repeat(1365) + '🍵'
    const second = '茶'.repeat(8192)
    const body = `<article>${first}<b>${second}</b></article>`
    const limit = new TextEncoder().encode(first + second).length
    const read = (size: number) => call(`/excerpt?limit=${size}`, { method: 'POST', body })
    expect(await (await read(limit)).json()).toBe(first + second)
    expect((await read(limit - 1)).status).toBe(413)
  })

  it.each([
    { selector: '', limit: 10 },
    { selector: '[', limit: 10 },
    { selector: 'p', limit: -1 },
    { selector: 'p', limit: 2.5 },
    { selector: 'p', limit: Number.MAX_SAFE_INTEGER + 1 },
  ])('releases rejected HTML text input for %j', async (query) => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const { id } = ctx.streams.add(body)
    await expect(htmlText({ id, ...query }, ctx)).rejects.toThrow(/Invalid HTML|selector/i)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it.each([
    ['<article>茶<b>水</b>!</article>', 200, '茶水!'],
    ['<article>茶<b>水</b>!!', 413, 'text too large'],
  ] as const)(
    'stops reading an open HTML source at the end tag or byte limit in %s',
    async (page, status, expected) => {
      const cancel = vi.fn<() => void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of new TextEncoder().encode(page)) controller.enqueue(Uint8Array.of(byte))
        },
        cancel,
      })
      const request = new Request('https://app/excerpt?limit=7', { method: 'POST', body })
      const { response, sizes } = await measuredReads(() => worker.fetch(request, {}))
      expect(response.status).toBe(status)
      const result: unknown = status === 200 ? await response.json() : await response.text()
      expect(result).toBe(expected)
      expect(sizes).toEqual([])
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    },
  )

  it.each([
    ['<meta name="title" content="other">', null],
    ['<meta property="og:title" content=""><meta property="og:title" content="later">', ''],
    [
      '<meta property="og:title"><meta property="og:title" content="茶 &amp; 菓子">',
      '茶 &amp; 菓子',
    ],
  ])('returns the first available meta attribute through Blood for %s', async (body, expected) => {
    const response = await call('/meta', { method: 'POST', body })
    expect(response.status).toBe(200)
    expect(await response.json()).toBe(expected)
  })

  it.each([
    ['<a>no href</a><div href="ignored">', []],
    ['<a href="/茶"><a href="">', ['/茶', '']],
    ['<a href=""><a href="one"><a><a href="one"><a href="two">', ['', 'one', 'one']],
  ])(
    'collects up to three links in document order through Blood for %s',
    async (body, expected) => {
      const response = await call('/links', { method: 'POST', body })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(expected)
    },
  )

  it('keeps the first value of each requested attribute in query order through Blood', async () => {
    const body = [
      '<img alt=""><img src="/tea.png" alt="other">',
      '<meta property="og:title"><meta property="og:title" content="茶 &amp; 水">',
      '<img src="/water.png">',
    ].join('')
    const response = await call('/preview', { method: 'POST', body })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(['茶 &amp; 水', '/tea.png', null, '', '/tea.png'])
  })

  it.each([
    ['/links', '<a href="/"><a><a href="/果物"><a href="🍎">', ['/', '/果物', '🍎']],
    [
      '/preview',
      '<link rel="canonical" href="/"><img src="/fruit"><meta property="og:title" content="果物"><img alt="🍎">',
      ['果物', '/fruit', '/', '🍎', '/fruit'],
    ],
  ])(
    'stops after the last requested attribute even when the page stays open for %s',
    async (path, page, expected) => {
      const cancel = vi.fn<() => void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode(page)
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        },
        cancel,
      })
      const response = await worker.fetch(
        new Request('https://app' + path, { method: 'POST', body }),
        {},
      )
      expect(await response.json()).toEqual(expected)
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it.each([
    null,
    [
      { selector: 'img', name: 'alt' },
      { selector: 'a', name: 'bad name' },
    ],
    [
      { selector: 'img', name: 'alt' },
      { selector: '[', name: 'src' },
    ],
    [{ selector: 'img', name: 'alt', extra: true }],
  ])('releases the entire input when a query list is invalid %#', async (queries) => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>({ cancel })
    const { id } = ctx.streams.add(input)
    await expect(htmlAttribute({ id }, ctx, json(queries))).rejects.toThrow(
      /Invalid HTML|selector/i,
    )
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.locked).toBe(false)
  })

  it('discards the page without reading if no attributes are requested', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const pull = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const { id } = ctx.streams.add(input)
    expect(await htmlAttribute({ id }, ctx, json([]))).toEqual(json([]))
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.locked).toBe(false)
  })

  it('stops after a split attribute without waiting for the rest of the page', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const { id } = ctx.streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode('<p>skip</p><a href="茶">')
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        },
        cancel,
      }),
    )
    const args = { id, selector: 'a', name: 'href' }
    expect(await htmlAttribute(args, ctx)).toEqual(json('茶'))
    expect(cancel).toHaveBeenCalledOnce()
    await expect(htmlAttribute(args, ctx)).rejects.toThrow('Unknown stream')
  })

  it('starts at the unread part of a chunk and keeps a match when cancellation fails', async () => {
    const ctx = new Invocation({})
    const prefix = '<a href="old">'
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${prefix}<a href="new">`))
      },
      cancel,
    })
    const { id } = ctx.streams.add(input)
    await ctx.streams.run('stream.readInto', id, prefix.length)
    expect(await htmlAttribute({ id, selector: 'a', name: 'href' }, ctx)).toEqual(json('new'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.locked).toBe(false)
  })

  it.each([
    { selector: '[', name: 'href' },
    { selector: 'a', name: 'data key' },
    { selector: 'a', name: 'href', limit: 0 },
    { selector: 'a', name: 'href', limit: 1.5 },
    { selector: 'a', name: 'href', limit: 2 ** 32 },
  ])('releases the input when an attribute query is invalid %#', async (query) => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>({ cancel })
    const { id } = ctx.streams.add(input)
    await expect(htmlAttribute({ id, ...query }, ctx)).rejects.toThrow(/Invalid HTML|selector/i)
    expect(cancel).toHaveBeenCalledOnce()
    expect(input.locked).toBe(false)
  })

  it('propagates a failed page read instead of reporting a missing attribute', async () => {
    const ctx = new Invocation({})
    const input = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('page read failed'))
      },
    })
    const { id } = ctx.streams.add(input)
    await expect(htmlAttribute({ id, selector: 'img', name: 'alt' }, ctx)).rejects.toThrow(
      'page read failed',
    )
    expect(input.locked).toBe(false)
  })

  it('defaults only a missing name and leaves unrelated elements intact', async () => {
    await env.KV.put('welcome.html', '<span data-name hidden>old</span><span>plain</span>')
    expect(await (await call('/welcome')).text()).toBe(
      '<span data-name>visitor</span><span>plain</span>',
    )
    expect(await (await call('/welcome?name=')).text()).toBe(
      '<span data-name></span><span>plain</span>',
    )
  })

  it('streams a KV template through Blood with escaped names and no stale length', async () => {
    const padding = 'a'.repeat(1_048_577)
    await env.KV.put('welcome.html', `<p>${padding}</p><span data-name hidden>guest</span>`)
    const name = encodeURIComponent('お茶 & <b>東京</b>')
    const response = await call(`/welcome?name=${name}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-length')).toBeNull()
    const output = await response.text()
    expect(output.slice(3, 3 + padding.length) === padding).toBe(true)
    expect(output.slice(3 + padding.length)).toBe(
      '</p><span data-name>お茶 &amp; &lt;b&gt;東京&lt;/b&gt;</span>',
    )
  })

  it('rejects invalid names before reading KV and cancels a template on HEAD', async () => {
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ cancel })
    const get = vi
      .fn<() => Promise<ReadableStream<Uint8Array> | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(source)
    const unused = vi.fn<() => void>()
    const KV = { get, list: unused, put: unused, delete: unused }
    const welcome = (query: string, method = 'GET') =>
      worker.fetch(new Request(`https://app/welcome${query}`, { method }), { KV })
    expect((await welcome('?name=%FF')).status).toBe(400)
    expect((await welcome('?name=a&%6eame=b')).status).toBe(400)
    expect((await welcome('', 'POST')).status).toBe(405)
    expect(get).not.toHaveBeenCalled()
    expect((await worker.fetch(new Request('https://app/welcome'), {})).status).toBe(503)
    expect((await welcome('')).status).toBe(404)
    const response = await welcome('', 'HEAD')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.body).toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith('welcome.html', { type: 'stream' })
  })

  it('matches selectors across UTF-8 splits and runs ordered text and attribute edits', async () => {
    const ctx = new Invocation({})
    const bytes = new TextEncoder().encode(
      '<main><p hidden>茶</p><b>old</b><i>keep</i><u>gone</u><s>old</s></main>',
    )
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const signal = new AbortController().signal
    const { id } = ctx.streams.add(source, signal)
    const rules = [
      { selector: 'main > p', action: { op: 'removeAttribute', name: 'hidden' } },
      { selector: 'p', action: { op: 'setAttribute', name: 'title', value: 'a"b' } },
      { selector: 'p', action: { op: 'prependText', text: '<' } },
      { selector: 'p', action: { op: 'appendText', text: '>' } },
      { selector: 'b', action: { op: 'beforeText', text: '1' } },
      { selector: 'b', action: { op: 'setText', text: '2<&>' } },
      { selector: 'b', action: { op: 'afterText', text: '3' } },
      { selector: 'i', action: { op: 'unwrap' } },
      { selector: 'u', action: { op: 'remove' } },
      { selector: 's', action: { op: 'replaceText', text: '🍵' } },
    ]
    expect(rewriteHtml(id, json(rules), ctx)).toEqual(json({ id: 2 }))
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    expect(ctx.streams.signal(2)).toBe(signal)
    expect(await new Response(ctx.streams.take(2)).text()).toBe(
      '<main><p title="a&quot;b">&lt;茶&gt;</p>1<b>2&lt;&amp;&gt;</b>3keep🍵</main>',
    )
  })

  it('yields transformed bytes before the source closes and forwards later source failures', async () => {
    const ctx = new Invocation({})
    const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const source = new ReadableStream<Uint8Array>({ start: started.resolve })
    const { id } = ctx.streams.add(source)
    const rules = [{ selector: 'p', action: { op: 'replaceText', text: 'tea' } }]
    expect(rewriteHtml(id, json(rules), ctx)).toEqual(json({ id: 2 }))
    const controller = await started.promise
    controller.enqueue(new TextEncoder().encode('<p>one</p>'))
    const first = await ctx.streams.run('stream.read', 2)
    expect(new TextDecoder().decode(first)).toBe('tea')
    const pending = ctx.streams.run('stream.read', 2)
    controller.error(new Error('upstream failed'))
    await expect(pending).rejects.toThrow('upstream failed')
    expect(() => ctx.streams.take(2)).toThrow('Unknown stream')
  })

  it('forwards untouched bytes for empty rules and moves the remaining stream exactly once', async () => {
    const ctx = new Invocation({})
    const bytes = Uint8Array.of(0, 255, 1)
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(2))
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const { id } = ctx.streams.add(source)
    expect(await ctx.streams.run('stream.read', id)).toEqual(Uint8Array.of(2))
    expect(rewriteHtml(id, json([]), ctx)).toEqual(json({ id: 2 }))
    expect(await ctx.streams.run('stream.read', 2)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
    expect(() => rewriteHtml(id, json([]), ctx)).toThrow('Unknown stream')
  })

  it.each([
    { selector: '[', action: { op: 'remove' } },
    { selector: ' ', action: { op: 'remove' } },
    { selector: '*', action: { op: 'setText', text: '<img>', html: true } },
    { selector: '*', action: { op: 'setAttribute', name: 'x y', value: 'value' } },
    { selector: '*', action: { op: 'removeAttribute', name: 'a\uFFFF' } },
    { selector: '*', action: { op: 'replaceText' } },
    { selector: '*', action: { op: 'unknown' } },
  ])('cancels once before parsing when rule %# is rejected', (invalid) => {
    const cancel = vi.fn<() => void>()
    const ctx = new Invocation({})
    const { id } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    const rules = [{ selector: 'i', action: { op: 'remove' } }, invalid]
    expect(() => rewriteHtml(id, json(rules), ctx)).toThrow(/Invalid HTML|selector/i)
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    expect(() => ctx.streams.take(2)).toThrow('Unknown stream')
  })
})

declare const IdentityTransformStream: new () => TransformStream<
  ArrayBuffer | ArrayBufferView,
  Uint8Array
>

describe('bounded reads into Wasm', () => {
  it.each([1, 2, 3, 4, 5, 131076])(
    'returns the unread payload after a split at %i',
    async (split) => {
      const bytes = Uint8Array.from({ length: 131076 }, (_, i) => i % 251)
      bytes.set(new TextEncoder().encode('DATA'))
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, split))
          controller.enqueue(bytes.slice(split))
          controller.close()
        },
      })
      const response = await worker.fetch(
        new Request('https://app/framed-payload', { method: 'POST', body }),
        {},
      )
      expect(response.status).toBe(200)
      expect(await response.arrayBuffer()).toEqual(bytes.slice(4).buffer)
    },
  )

  it('cancels a stalled request before the prefix is complete', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('DA'))
      },
      cancel,
    })
    const response = await worker.fetch(
      new Request('https://app/framed-payload', { method: 'POST', body }),
      {},
    )
    expect(response.status).toBe(408)
    expect(await response.text()).toBe('prefix timed out')
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('reports EOF before the buffer is full', async () => {
    const response = await call('/framed-payload', { method: 'POST', body: 'DAT' })
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('truncated prefix')
  })

  it('reports a timeout on a stalled native workerd byte stream', async () => {
    const streams = new Streams()
    const { readable } = new IdentityTransformStream()
    const { id } = streams.add(readable)
    await expect(streams.run('stream.read', id, undefined, 20)).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    expect(readable.locked).toBe(false)
    expect(() => streams.take(id)).toThrow('Unknown stream')
  })
})

const writeServiceStream = (body: ReadableStream<Uint8Array>, options = '', method = 'GET') =>
  worker.fetch(new Request(`https://app/chunks?service=1${options}`, { method }), {
    SERVICE: { fetch: () => new Response(body) },
  })

describe('ResponseWriter stream transfer', () => {
  it.each(['', '&length=196619'])(
    'pipes a service body between Blood writes %s',
    async (options) => {
      const text = '茶'.repeat(65536)
      const body = new Blob([text]).stream()
      const { sizes } = await measuredReads(async () => {
        const response = await writeServiceStream(body, options)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(`first${text}second`)
        return response
      })
      expect(sizes).toEqual([])
      expect(body.locked).toBe(false)
    },
  )

  it('pipes pending bytes after a bounded prefix read and includes later chunks', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('#茶'))
        controller.enqueue(new TextEncoder().encode('葉'))
        controller.close()
      },
    })
    const { sizes } = await measuredReads(async () => {
      const response = await writeServiceStream(body, '&skip=1')
      expect(await response.text()).toBe('first茶葉second')
      return response
    })
    expect(sizes).toEqual([1])
    expect(body.locked).toBe(false)
  })

  it.each(['', '&length=12'])(
    'cancels a stalled service body when the client leaves after the prefix %s',
    async (options) => {
      const pulling = Promise.withResolvers<void>()
      const cancel = vi.fn<() => void>()
      const body = new ReadableStream<Uint8Array>(
        { pull: () => pulling.resolve(), cancel },
        { highWaterMark: 0 },
      )
      const response = await writeServiceStream(body, options)
      const reader = response.body?.getReader()
      if (!reader) throw new TypeError('Missing response body')
      expect((await reader.read()).value).toEqual(new TextEncoder().encode('first'))
      await pulling.promise
      await reader.cancel()
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
      expect(body.locked).toBe(false)
    },
  )

  it('cancels a HEAD source without pulling it', async () => {
    const pull = vi.fn<() => void>()
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    const response = await writeServiceStream(body, '', 'HEAD')
    expect(response.body).toBeNull()
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    expect(pull).not.toHaveBeenCalled()
  })
})

describe('request body tee', () => {
  it('forwards bytes to the response and a background KV task in the same invocation', async () => {
    const ctx = createExecutionContext()
    const bytes = Uint8Array.from({ length: 65536 }, (_, i) => i % 253)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 1))
        controller.enqueue(bytes.slice(1, 4097))
        controller.enqueue(bytes.slice(4097))
        controller.close()
      },
    })
    const response = await worker.fetch(
      new Request('https://app/tee', { method: 'POST', body }),
      env,
      ctx,
    )
    expect(response.status).toBe(200)
    const [result] = await Promise.all([response.arrayBuffer(), waitOnExecutionContext(ctx)])
    expect(new Uint8Array(result)).toEqual(bytes)
    expect(await env.KV.get('last-task', 'arrayBuffer')).toEqual(bytes.buffer)
  })

  it('can cancel one branch before sending the other to the client', async () => {
    const bytes = Uint8Array.from({ length: 128 * 1024 + 1 }, (_, i) => i % 239)
    const response = await call('/tee?skip=1', { method: 'POST', body: bytes })
    expect(response.status).toBe(200)
    expect(await response.arrayBuffer()).toEqual(bytes.buffer)
  })
})

describe('bounded form submission', () => {
  it('forwards repeated fields and files to a service as a new multipart request', async () => {
    const body = new FormData()
    const data = Uint8Array.from({ length: 4097 }, (_, i) => i % 256)
    body.append('tag', 'first')
    body.append('file', new Blob([data], { type: 'application/pdf' }), 'document.pdf')
    body.append('tag', '次')
    body.append('file', new Blob([]), 'empty.bin')
    const request = new Request('https://app/form?forward=1', { method: 'POST', body })
    const fetch = vi.fn<(req: Request) => Promise<Response>>().mockImplementation(async (req) => {
      expect(req.url).toBe('https://files.example/submit')
      expect(req.headers.get('x-origin')).toBe('form')
      expect(req.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
      expect(req.headers.get('content-type')).not.toBe(request.headers.get('content-type'))
      const form = await req.formData()
      expect(Array.from(form.keys())).toEqual(['tag', 'file', 'tag', 'file', 'tag'])
      expect(form.getAll('tag')).toEqual(['first', '次', 'reviewed'])
      const [first, second] = form.getAll('file')
      if (typeof first === 'string' || typeof second === 'string')
        throw new TypeError('Expected file fields')
      expect(first.name).toBe('document.pdf')
      expect(first.type).toBe('application/pdf')
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(data)
      expect(second.name).toBe('empty.bin')
      expect(second.size).toBe(0)
      return new Response('received', { status: 201 })
    })
    const response = await worker.fetch(request, { SERVICE: { fetch } })
    expect(await response.text()).toBe('received')
    expect(response.status).toBe(201)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('transfers a multipart file to the response as a stream', async () => {
    const bytes = Uint8Array.from({ length: 5120 }, (_, index) => index % 256)
    const body = new FormData()
    body.set('upload', new Blob([bytes], { type: 'application/octet-stream' }), 'sample.bin')
    const response = await call('/form', { method: 'POST', body })
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it('bounds the encoded form and handles repeated URL-encoded fields', async () => {
    const post = (body: string) =>
      call('/form', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      })
    const text = 'x'.repeat(8192 - 2)
    expect(await (await post('q=' + text)).json()).toEqual([{ kind: 'text', value: text }])
    expect(await (await post('q=tea+time&q=%E9%9B%AA')).json()).toEqual([
      { kind: 'text', value: 'tea time' },
      { kind: 'text', value: '雪' },
    ])
    const large = await post('q=' + text + 'x')
    expect(large.status).toBe(413)
    expect(await large.text()).toBe('8193')
    expect((await call('/form', { method: 'POST', body: 'wrong type' })).status).toBe(400)
  })
})

async function gzipPayload(size: number) {
  const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 17) % 256)
  const archive = await call('/gzip', { method: 'POST', body: bytes })
  expect(archive.status).toBe(200)
  expect(archive.headers.get('content-type')).toBe('application/gzip')
  expect(archive.headers.get('cache-control')).toBe('no-store')
  expect(archive.headers.has('content-encoding')).toBe(false)
  const compressed = new Uint8Array(await archive.arrayBuffer())
  expect(compressed.subarray(0, 3)).toEqual(Uint8Array.of(31, 139, 8))
  return { bytes, compressed }
}

describe('Compression Streams on workerd', () => {
  it('returns a gzip file through Blood and accepts exactly 1 MiB of decoded binary data', async () => {
    const { bytes, compressed } = await gzipPayload(1_048_576)
    const result = await call('/gunzip', { method: 'POST', body: compressed })
    expect(result.status).toBe(200)
    expect(result.headers.get('content-type')).toBe('application/octet-stream')
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.arrayBuffer()).toStrictEqual(bytes.buffer)
  })

  it('accepts a valid empty gzip member split across the header and trailer', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(31, 139, 8))
        controller.enqueue(Uint8Array.of(0, 0, 0, 0, 0, 0, 3, 3, 0, 0))
        controller.enqueue(new Uint8Array(7))
        controller.close()
      },
    })
    const result = await call('/gunzip', { method: 'POST', body })
    expect(result.status).toBe(200)
    expect(await result.arrayBuffer()).toStrictEqual(new ArrayBuffer(0))
  })

  it('rejects a small archive expanding one byte past the limit without a partial response', async () => {
    const { compressed } = await gzipPayload(1_048_577)
    expect(compressed.byteLength).toBeLessThan(8192)
    const result = await call('/gunzip', { method: 'POST', body: compressed })
    expect(result.status).toBe(413)
    expect(await result.text()).toBe('expanded body exceeds 1 MiB')
  })

  it('rejects damaged gzip data through Blood before returning decoded bytes', async () => {
    const { compressed } = await gzipPayload(4097)
    const damaged = compressed.slice()
    damaged[damaged.length - 8] ^= 1
    await Promise.all(
      [Uint8Array.of(1, 2, 3), compressed.slice(0, -5), damaged].map(async (body) => {
        const result = await call('/gunzip', { method: 'POST', body })
        expect(result.status).toBe(400)
        expect(await result.text()).toBe('invalid gzip body')
      }),
    )
  })

  it.each(['/gzip', '/gunzip'])('requires a POST body for %s', async (path) => {
    expect((await call(path)).status).toBe(405)
    expect((await call(path, { method: 'POST' })).status).toBe(400)
  })

  it.each(['gzip', 'deflate', 'deflate-raw'])(
    'round trips a binary stream through %s',
    async (format) => {
      const bytes = Uint8Array.from({ length: 1048593 }, (_, i) => (i * 17) % 256)
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 4097))
          controller.enqueue(bytes.subarray(4097))
          controller.close()
        },
      })
      const { streams } = new Invocation({})
      const input = streams.add(source)
      expect(await streams.run('stream.compress', input.id, format)).toEqual(json({ id: 2 }))
      expect(await streams.run('stream.decompress', 2, format)).toEqual(json({ id: 3 }))
      const result = await new Response(streams.take(3)).arrayBuffer()
      expect(result.byteLength).toBe(bytes.byteLength)
      expect(result).toStrictEqual(bytes.buffer)
      expect(() => streams.take(input.id)).toThrow('Unknown stream')
      expect(() => streams.take(2)).toThrow('Unknown stream')
    },
  )
})

describe('Pages Functions through Blood on workerd', () => {
  const onRequest = createPagesFunction(mod)
  const context = {
    env,
    functionPath: '/pages/tea/a/b',
    params: { user: 'tea', path: ['a', 'b'] },
    next() {
      throw new Error('Unexpected next call')
    },
  }

  it('projects route parameters and reads just the requested middleware field', async () => {
    const data = {
      locale: 'ja-JP',
      get unused() {
        throw new Error('Unexpected field access')
      },
    }
    const request = new Request('https://app/pages/tea/a/b?q=1')
    const response = await onRequest({ ...context, request, data })
    expect(await response.json()).toEqual({
      route: { function_path: context.functionPath, params: context.params },
      locale: 'ja-JP',
    })
    const absent = await onRequest({ ...context, request, params: { path: ['雪'] } })
    expect(await absent.json()).toMatchObject({ route: { params: { path: ['雪'] } }, locale: null })
    const mismatch = await onRequest({ ...context, request, params: { path: 'a/b' } })
    expect(mismatch.status).toBe(500)
    expect(await mismatch.text()).toContain('BadWire')
  })

  it.each([null, undefined, '', 'ja-JP'])(
    'keeps a nullable Pages field %o distinct from an invalid value',
    async (locale) => {
      const request = new Request('https://app/pages/tea/a/b')
      const response = await onRequest({ ...context, request, data: { locale } })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ locale: locale ?? null })
    },
  )

  it.each([NaN, Infinity, new Date(0), { toJSON: () => 'ja-JP' }])(
    'rejects a Pages field %o that would turn into a valid locale',
    async (locale) => {
      const request = new Request('https://app/pages/tea/a/b')
      const response = await onRequest({ ...context, request, data: { locale } })
      expect(response.status).toBe(500)
      expect(await response.text()).toContain('CallError.Failed')
    },
  )

  it('forwards headers, query and a binary upload once to the next function', async () => {
    const bytes = new Uint8Array(65537).fill(255)
    bytes[4096] = 0
    const request = new Request('https://app/pages/next?part=1&part=2', {
      method: 'POST',
      headers: { 'x-file': 'a.bin' },
      body: bytes,
    })
    const next = vi.fn<(req: Request) => Promise<Response>>((req) =>
      Promise.resolve(new Response(req.body, { status: 201, headers: { 'x-next': 'true' } })),
    )
    const response = await onRequest({ ...context, request, next })
    expect(response.status).toBe(201)
    expect(response.headers.get('x-next')).toBe('true')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(next).toHaveBeenCalledOnce()
    const forwarded = next.mock.calls[0]?.[0]
    expect(forwarded?.method).toBe('POST')
    expect(forwarded?.url).toBe(request.url)
    expect(forwarded?.headers.get('x-file')).toBe('a.bin')
  })

  it('uses the Pages context for task registration and pass-through', async () => {
    const ctx = createExecutionContext()
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>((task) => ctx.waitUntil(task))
    const queued = await onRequest({ ...context, request: taskRequest('pages'), waitUntil })
    expect(queued.status).toBe(200)
    expect(waitUntil).toHaveBeenCalledOnce()
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('last-task')).toBe('pages')
    const passThroughOnException = vi.fn<() => void>()
    const request = new Request('https://app/pass')
    await expect(onRequest({ ...context, request, passThroughOnException })).rejects.toThrow(
      'delegate to origin',
    )
    expect(passThroughOnException).toHaveBeenCalledOnce()
  })

  it('reports missing Pages bindings and downstream failures without falling back to fetch', async () => {
    expect((await call('/pages/next')).status).toBe(404)
    expect((await call('/pages/tea/a/b')).status).toBe(404)
    const next = vi.fn<() => Promise<Response>>().mockRejectedValue(new Error('failed'))
    const failed = await onRequest({
      ...context,
      request: new Request('https://app/pages/next'),
      next,
    })
    expect(failed.status).toBe(500)
    expect(next).toHaveBeenCalledOnce()
  })
})

const frameSvg = (height: number, rects: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="${height}">${rects}</svg>`

const renderFrame = async (query: string, body: string) => {
  const response = await call('/images/frame?' + query, { method: 'POST', body })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('image/png')
  return new Uint8Array(await response.arrayBuffer())
}

describe('Media Transformations through Blood with an injected binding', () => {
  it.each([
    { mode: 'video', type: 'video/mp4', options: { time: '2s', duration: '5s', audio: false } },
    { mode: 'frame', type: 'image/jpeg', options: { time: '2s', format: 'jpg' } },
    { mode: 'audio', type: 'audio/mp4', options: { time: '0s', format: 'm4a' } },
    {
      mode: 'spritesheet',
      type: 'image/jpeg',
      options: { time: '2s', duration: '60s', imageCount: 8 },
    },
  ])(
    'forwards $mode options and returns the streamed result with headers',
    async ({ mode, type, options }) => {
      const bytes = Uint8Array.from({ length: 131073 }, (_, i) => i % 251)
      const request = new Request(`https://app/media?mode=${mode}`, { method: 'POST', body: bytes })
      const response = vi.fn<() => Promise<Response>>(() =>
        Promise.resolve(
          new Response(request.body, {
            status: 201,
            headers: { 'content-type': type, 'x-asset': 'preview' },
          }),
        ),
      )
      const output = vi.fn<(options: unknown) => unknown>(() => ({ response }))
      const transform = vi.fn<(resize: unknown) => unknown>(() => ({ output }))
      const input = vi.fn<(stream: ReadableStream<Uint8Array>) => unknown>(() => ({
        transform,
        output,
      }))
      const result = await worker.fetch(request, { MEDIA: { input } })
      expect(input).toHaveBeenCalledExactlyOnceWith(request.body)
      expect(transform.mock.calls).toEqual(
        mode === 'audio' ? [] : [[{ width: 640, height: 360, fit: 'cover' }]],
      )
      expect(output).toHaveBeenCalledExactlyOnceWith({ mode, ...options })
      expect(response).toHaveBeenCalledOnce()
      expect(result.status).toBe(201)
      expect(result.headers.get('content-type')).toBe(type)
      expect(result.headers.get('x-asset')).toBe('preview')
      expect(await result.arrayBuffer()).toEqual(bytes.buffer)
    },
  )

  it('preserves a media error through a failed input cancellation', async () => {
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('already closed'))
    const body = new ReadableStream<Uint8Array>({ cancel })
    const request = new Request('https://app/media?mode=audio', { method: 'POST', body })
    const response = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValue(Object.assign(new Error('Unsupported input'), { code: 9102 }))
    const result = await worker.fetch(request, {
      MEDIA: { input: () => ({ output: () => ({ response }) }) },
    })
    expect(result.status).toBe(422)
    expect(await result.text()).toBe('9102 Unsupported input')
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('Images through Blood on workerd', () => {
  it('stores an image stream, replaces metadata, and reports deletion only once', async () => {
    const url = '/images/hosted?id=posters%2Ftea'
    const saved = await call(url, { method: 'POST', body: gif })
    const fields = { id: 'posters/tea', filename: 'poster.gif', creator: 'press' }
    expect(await saved.json()).toMatchObject({ ...fields, meta: { stage: 'proof' } })
    const updated = await call(url, { method: 'PATCH' })
    expect(await updated.json()).toMatchObject({ ...fields, requireSignedURLs: false })
    const item: unknown = await (await call(url)).json()
    expect(isRecord(item) && item.meta).toEqual({ approved: true })
    expect(new Uint8Array(await (await call(url + '&original')).arrayBuffer())).toEqual(gif)
    expect(await (await call(url, { method: 'DELETE' })).json()).toBe(true)
    expect(await (await call(url, { method: 'DELETE' })).json()).toBe(false)
    expect((await call(url)).status).toBe(404)
  })

  it.each(['', '&buffered'])('uploads base64 with a generated image ID %s', async (mode) => {
    const saved = await call('/images/hosted?base64' + mode, {
      method: 'POST',
      body: btoa(String.fromCharCode(...gif)),
    })
    const item: unknown = await saved.json()
    if (!isRecord(item) || typeof item.id !== 'string') throw new Error('Missing image ID')
    const original = await call('/images/hosted?original&id=' + encodeURIComponent(item.id))
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(gif)
  })

  it('reads hosted images by ID and cursor and streams the original bytes', async () => {
    const upload = (id: string, creator: string, priority: number) =>
      env.IMAGES.hosted.upload(gif.buffer, {
        id,
        creator,
        filename: 'label.gif',
        metadata: {
          published: false,
          size: gif.length,
          tags: ['tea'],
          priority,
          config: { region: 'jp' },
        },
      })
    await upload('art/a', 'studio', 1)
    await upload('art/b', 'studio', 2)
    await upload('art/c', 'archive', 2)
    const filter = {
      metadata: {
        published: false,
        'config.region': { in: ['jp', 'us'] },
        priority: { gte: 2, lt: 4 },
      },
    }
    const filtered = await call(
      '/images/hosted?filter=' + encodeURIComponent(JSON.stringify(filter)),
    )
    expect(await filtered.json()).toMatchObject({ listComplete: true, images: [{ id: 'art/b' }] })
    const first: unknown = await (await call('/images/hosted')).json()
    expect(first).toMatchObject({ listComplete: false, images: [{ id: 'art/a' }] })
    if (!isRecord(first) || typeof first.cursor !== 'string') throw new Error('Missing cursor')
    const second = await call('/images/hosted?cursor=' + encodeURIComponent(first.cursor))
    expect(await second.json()).toMatchObject({ listComplete: true, images: [{ id: 'art/b' }] })
    const details = await call('/images/hosted?id=art%2Fa')
    expect(await details.json()).toMatchObject({
      id: 'art/a',
      filename: 'label.gif',
      creator: 'studio',
      requireSignedURLs: false,
      meta: { published: false, size: gif.length, tags: ['tea'] },
    })
    const original = await call('/images/hosted?id=art%2Fa&original')
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(gif)
    expect((await call('/images/hosted?id=missing')).status).toBe(404)
    expect((await call('/images/hosted?id=missing&original')).status).toBe(404)
  })

  it.each(['standalone image', 'watermark'])('renders a text label as a %s', async (kind) => {
    const overlay = kind === 'watermark'
    const bytes = Uint8Array.of(1, 2, 3)
    const output = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'image/png',
      image: () => new Blob([bytes]).stream(),
    })
    const resized = { output }
    const transform = vi.fn<(step: unknown) => unknown>().mockReturnValue(resized)
    const draw = vi.fn<(label: unknown, options: unknown) => unknown>().mockReturnValue({ output })
    const text = vi
      .fn<(content: string, options: unknown) => unknown>()
      .mockReturnValue({ transform, output })
    const input = vi.fn<(body: ReadableStream) => unknown>().mockReturnValue({ draw })
    const request = new Request('https://app/images/text', {
      method: 'POST',
      body: overlay ? 'photo' : undefined,
    })
    const response = await worker.fetch(request, { IMAGES: overlay ? { text, input } : { text } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(text).toHaveBeenCalledExactlyOnceWith('緑茶', {
      font: { url: 'https://assets.example/tea.woff2' },
      size: 24,
      color: '#305040',
    })
    expect(output).toHaveBeenCalledExactlyOnceWith({ format: 'image/png' })
    expect(transform.mock.calls).toEqual(overlay ? [[{ width: 64 }]] : [])
    expect(draw.mock.calls).toEqual(overlay ? [[resized, { left: 0, bottom: 2 }]] : [])
    const photos = await Promise.all(input.mock.calls.map(([body]) => new Response(body).text()))
    expect(photos).toEqual(overlay ? ['photo'] : [])
  })

  it('rejects an overlong label before starting a transform', async () => {
    const text = vi.fn<() => unknown>()
    const url = 'https://app/images/text?label=' + 'x'.repeat(1001)
    const response = await worker.fetch(new Request(url, { method: 'POST' }), { IMAGES: { text } })
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('Failed')
    expect(text).not.toHaveBeenCalled()
  })

  it('cancels the unread image when the worker returns early for a missing logo', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
    const request = new Request('https://app/images/watermark', { method: 'POST', body })
    const response = await worker.fetch(request, { KV: env.KV })
    expect(response.status).toBe(404)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('keeps the requested side of a two-color SVG and fills letterboxing with the chosen color', async () => {
    const sides =
      '<rect width="2" height="2" fill="red"/><rect x="2" width="2" height="2" fill="blue"/>'
    const original = frameSvg(2, sides)
    const left = await renderFrame('edge=left', original)
    const right = await renderFrame('edge=right', original)
    expect(left).not.toEqual(right)
    expect(left).toEqual(
      await renderFrame('edge=left', frameSvg(2, '<rect width="4" height="2" fill="red"/>')),
    )
    expect(right).toEqual(
      await renderFrame('edge=right', frameSvg(2, '<rect width="4" height="2" fill="blue"/>')),
    )
    const expected = frameSvg(
      4,
      '<rect width="4" height="4" fill="#123456"/><g transform="translate(0,1)">' + sides + '</g>',
    )
    expect(await renderFrame('pad=1', original)).toEqual(await renderFrame('pad=1', expected))
  })

  it('reads raster metadata and distinguishes SVG with the local binding', async () => {
    const raster = await call('/images/info', { method: 'POST', body: gif })
    expect(raster.status).toBe(200)
    expect(await raster.json()).toEqual({
      format: 'image/gif',
      file_size: gif.length,
      width: 1,
      height: 1,
    })
    const svg = await call('/images/info', {
      method: 'POST',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"></svg>',
    })
    expect(await svg.json()).toEqual({ format: 'image/svg+xml' })
  })

  it.each(['/images/info', '/images/resize?width=8', '/images/watermark'])(
    'handles base64 streams like binary input at %s',
    async (route) => {
      if (route === '/images/watermark') await env.KV.put('logo', gif)
      const url = route + (route.includes('?') ? '&' : '?') + 'base64'
      const binary = await call(route, { method: 'POST', body: gif })
      const encoded = await call(url, { method: 'POST', body: btoa(String.fromCharCode(...gif)) })
      expect(binary.status).toBe(200)
      expect(encoded.status).toBe(200)
      expect(await encoded.bytes()).toEqual(await binary.bytes())
    },
  )

  it('rejects non-POST, absent bodies and invalid files separately', async () => {
    expect((await call('/images/info')).status).toBe(405)
    expect((await call('/images/info', { method: 'POST' })).status).toBe(400)
    const invalid = await call('/images/info', { method: 'POST', body: 'not an image' })
    expect(invalid.status).toBe(422)
    expect(await invalid.text()).toMatch(/^Images error \d+$/)
  })

  it('returns the requested canvas and format from the local Images binding', async () => {
    await env.KV.put('logo', gif)
    const response = await call('/images/watermark', { method: 'POST', body: gif })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    const inspected = await call('/images/info', { method: 'POST', body: response.body })
    expect(await inspected.json()).toMatchObject({ format: 'image/png', width: 16, height: 16 })
  })

  it('places the transformed KV watermark between the base resize and final rotation', async () => {
    await env.KV.put('logo', 'watermark')
    const output = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
      contentType: () => 'image/png',
      image: () => new Response(Uint8Array.of(0, 128, 255)).body,
    })
    const rotate = vi.fn<(step: unknown) => unknown>(() => ({ output }))
    const draw = vi.fn<(layer: unknown, options: unknown) => unknown>(() => ({ transform: rotate }))
    const resize = vi.fn<(step: unknown) => unknown>(() => ({ draw }))
    const layer = {}
    const scale = vi.fn<(step: unknown) => unknown>(() => layer)
    const input = vi
      .fn<(stream: ReadableStream<Uint8Array>) => unknown>()
      .mockReturnValueOnce({ transform: resize })
      .mockReturnValueOnce({ transform: scale })
    const response = await worker.fetch(
      new Request('https://app/images/watermark', { method: 'POST', body: 'photo' }),
      { KV: env.KV, IMAGES: { input } },
    )
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(0, 128, 255))
    expect(input).toHaveBeenCalledTimes(2)
    expect(await new Response(input.mock.calls[0]?.[0]).text()).toBe('photo')
    expect(await new Response(input.mock.calls[1]?.[0]).text()).toBe('watermark')
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 16, fit: 'contain' })
    expect(scale).toHaveBeenCalledExactlyOnceWith({
      width: 4,
      flip: 'h',
      blur: 0,
      sharpen: 1.25,
      background: `rgba(255,34,12,${127 / 255})`,
    })
    expect(draw).toHaveBeenCalledExactlyOnceWith(layer, {
      right: 1,
      bottom: 0,
      opacity: 0.75,
      repeat: true,
      composite: 'over',
    })
    expect(rotate).toHaveBeenCalledExactlyOnceWith({ rotate: 90 })
    expect(output).toHaveBeenCalledExactlyOnceWith({ format: 'image/png' })
  })

  it('pipes a resized WebP back to the metadata endpoint', async () => {
    const resized = await call('/images/resize?width=16', { method: 'POST', body: gif })
    expect(resized.status).toBe(200)
    expect(resized.headers.get('content-type')).toBe('image/webp')
    const inspected = await call('/images/info', { method: 'POST', body: resized.body })
    expect(await inspected.json()).toMatchObject({ format: 'image/webp', width: 16, height: 16 })
  })

  it.each(['', 'width=0', 'width=1025', 'width=1&width=2', 'width=%FF', 'width=1.2'])(
    'rejects invalid resize widths in %s',
    async (query) => {
      const response = await call(`/images/resize?${query}`, { method: 'POST', body: gif })
      expect(response.status).toBe(400)
    },
  )
})

describe('Workflows through Blood on workerd', () => {
  it.each([
    ['stop', 200, /^0$/],
    ['end', 200, /^\[\]$/],
    ['read', 500, /Failed/],
    ['close', 500, /Failed/],
    ['both', 500, /BadWire/],
  ] as const)(
    'closes the monitored subscription once on %s and keeps the original read error',
    async (outcome, status, body) => {
      const close = vi.fn<() => void>(() => {
        if (outcome === 'close' || outcome === 'both') throw new Error('close failed')
      })
      const next = vi.fn<() => Promise<unknown>>()
      if (outcome === 'read') next.mockRejectedValueOnce(new Error('read failed'))
      else if (outcome === 'stop' || outcome === 'both') {
        next.mockResolvedValueOnce({
          done: false,
          value: {
            instanceId: 'job',
            eventId: 0,
            timestamp: 123,
            type: outcome === 'both' ? 'step_completed' : 'workflow_started',
          },
        })
      } else next.mockResolvedValueOnce({ done: true })
      const subscribe = vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValue({ next, [Symbol.dispose]: close })
      const instance = { id: 'job', subscribe, status: vi.fn<() => void>() }
      const GREETINGS = { get: () => Promise.resolve(instance), create: vi.fn<() => void>() }
      const response = await worker.fetch(
        new Request('https://app/workflow?id=job&action=history&first=1'),
        { GREETINGS },
      )
      expect(subscribe).toHaveBeenCalledOnce()
      expect(next).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
      expect(instance.status).not.toHaveBeenCalled()
      expect(response.status).toBe(status)
      expect(await response.text()).toMatch(body)
    },
  )

  it('subscribes to filtered Workflow history and resumes after the last consumed event', async () => {
    const created = await call('/workflow?action=create&name=History', { method: 'POST' })
    const instanceId = await created.text()
    const path = `/workflow?id=${instanceId}&action=history`
    const cursor = await (await call(`${path}&first=1`)).text()
    expect(cursor).toMatch(/^\d+$/u)
    const output = { message: 'Hello, History!' }
    const rest = await call(`${path}&cursor=${cursor}`)
    expect(await rest.json()).toMatchObject([
      { instanceId, type: 'step_completed', stepName: 'Build greeting-1', output },
      { instanceId, type: 'workflow_completed', output },
    ])
    const all = await call(path)
    expect(await all.json()).toMatchObject([
      {
        instanceId,
        eventId: Number(cursor),
        type: 'workflow_started',
        params: { name: 'History' },
      },
      { instanceId, type: 'step_completed', output },
      { instanceId, type: 'workflow_completed', output },
    ])
    const unfiltered = await call(`${path}&all=1`)
    const events: unknown = await unfiltered.json()
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'step_started',
        config: { retries: { limit: 2, delay: 250, backoff: 'linear' }, timeout: 5000 },
      }),
    )
    expect(events).toContainEqual(expect.objectContaining({ type: 'attempt_started', attempt: 1 }))
  })

  it('creates and reads a local Workflow through the exported binding', async () => {
    const created = await call('/workflow?action=create&name=Cloudflare&retention=1', {
      method: 'POST',
    })
    expect(created.status).toBe(200)
    const id = await created.text()
    await expect
      .poll(() => workflowStatus(id))
      .toMatchObject({ status: 'complete', output: { message: 'Hello, Cloudflare!' } })
  })

  it.each([
    { state: 'completed', message: 'Hello, Tea!', reason: 'delivery canceled' },
    { state: 'failed', message: 'no output', reason: 'greeting step failed: CallError.Failed' },
  ])(
    'rolls back a $state greeting step in a fresh Wasm invocation',
    async ({ state, message, reason }) => {
      const id = 'rollback-' + state
      await using flow = await introspectWorkflowInstance(env.TEST_GREETINGS, id)
      if (state === 'failed') {
        await flow.modify(async (m) => {
          await m.disableRetryDelays()
          await m.mockStepError({ name: 'Build greeting' }, new Error('unavailable'), 3)
        })
      }
      const created = await call('/workflow?action=create&cancel=1&id=' + id + '&name=Tea', {
        method: 'POST',
      })
      expect(await created.text()).toBe(id)
      await flow.waitForStatus('errored')
      expect(await workflowStatus(id)).toMatchObject({
        status: 'errored',
        error: { message: reason },
      })
      const history = await call('/workflow?action=history&all=1&id=' + id)
      const events: unknown = await history.json()
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'rollback_step_started',
          stepName: 'Build greeting-1',
          config: { timeout: 5000, retries: { limit: 0, delay: 0, backoff: 'exponential' } },
        }),
      )
      expect(events).toContainEqual(expect.objectContaining({ type: 'rollback_completed' }))
      expect(await env.KV.get('last-rollback')).toBe(
        ['Build greeting', 1, 'Tea', message, reason].join('|'),
      )
    },
  )

  it('starts local Workflows with shared input then deletes their state individually and in batches', async () => {
    const created = await call('/workflow?action=many&name=Team&retention=1&locality=1', {
      method: 'POST',
    })
    expect(created.status).toBe(200)
    const ids: unknown = await created.json()
    if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string')) {
      throw new TypeError('Expected generated Workflow IDs')
    }
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    await Promise.all(
      ids.map(async (id) => {
        await expect
          .poll(() => workflowStatus(id))
          .toMatchObject({
            status: 'complete',
            output: { message: 'Hello, Team!' },
          })
      }),
    )
    const [first, second] = ids
    const removed = await call('/workflow?id=' + first, { method: 'DELETE' })
    expect(removed.status).toBe(204)
    const query = new URLSearchParams({ action: 'batch' })
    for (const id of [second, first, second, first]) query.append('id', id)
    const batch = await call('/workflow?' + query.toString(), { method: 'DELETE' })
    expect(batch.status).toBe(200)
    expect(await batch.json()).toMatchObject({
      deleted: [{ id: second }, { id: second }],
      errors: [
        { id: first, code: 10400 },
        { id: first, code: 10400 },
      ],
    })
    const again = await call('/workflow?action=batch&id=' + second, { method: 'DELETE' })
    expect(await again.json()).toMatchObject({ deleted: [], errors: [{ id: second, code: 10400 }] })
  })

  it.each([2, 3])(
    'applies the retry limit to %i consecutive greeting failures',
    async (failures) => {
      const id = `retry-${failures}`
      await using flow = await introspectWorkflowInstance(env.TEST_GREETINGS, id)
      await flow.modify(async (m) => {
        await m.disableRetryDelays()
        await m.mockStepError({ name: 'Build greeting' }, new Error('transient'), failures)
      })
      const created = await call(`/workflow?action=create&id=${id}&name=Retry`, { method: 'POST' })
      expect(await created.text()).toBe(id)
      const status = failures === 2 ? 'complete' : 'errored'
      await flow.waitForStatus(status)
      const expected =
        status === 'complete'
          ? { status, output: { message: 'Hello, Retry!' } }
          : { status, error: { message: 'greeting step failed: CallError.Failed' } }
      const response = await call(`/workflow?id=${id}`)
      expect(await response.json()).toMatchObject(expected)
    },
  )

  it('reuses a received event when restarting the greeting step', async () => {
    const created = await call('/workflow?action=create&wait=1&name=initial', { method: 'POST' })
    expect(created.status).toBe(200)
    const id = await created.text()
    const path = `/workflow?id=${id}`
    const status = async (): Promise<unknown> => (await call(path)).json()
    await expect
      .poll(async () => {
        const current = await status()
        return current && typeof current === 'object' && 'status' in current
          ? current.status
          : undefined
      })
      .toMatch(/^(running|waiting)$/u)
    const name = '東京 + お茶'
    const response = await call(`${path}&action=event&name=${encodeURIComponent(name)}`, {
      method: 'POST',
    })
    expect(response.status).toBe(204)
    await expect
      .poll(status)
      .toMatchObject({ status: 'complete', output: { message: `Hello, ${name}!` } })
    await using flow = await introspectWorkflowInstance(env.TEST_GREETINGS, id)
    const output = { message: 'Recomputed greeting' }
    await flow.modify(async (m) => {
      await m.mockStepResult({ name: 'Build greeting' }, output)
    })
    const retry = await call(`${path}&action=retry`, { method: 'POST' })
    expect(retry.status).toBe(204)
    await expect.poll(status).toMatchObject({ status: 'complete', output })
  })

  it('preserves typed parameters, outcomes, batch errors and lifecycle calls', async () => {
    const instance = {
      id: 'job',
      status: vi.fn<() => Promise<unknown>>(),
      sendEvent: vi.fn<(event: unknown) => Promise<void>>(),
      pause: vi.fn<() => Promise<void>>(),
      resume: vi.fn<() => Promise<void>>(),
      terminate: vi.fn<() => Promise<void>>(),
      restart: vi.fn<() => Promise<void>>(),
    }
    const errors = [{ index: 0, id: 'job', code: 10405, message: 'already exists' }]
    const flow = {
      create: vi.fn<(value: unknown) => Promise<typeof instance>>().mockResolvedValue(instance),
      get: vi.fn<(value: unknown) => Promise<typeof instance>>().mockResolvedValue(instance),
      createBatch: vi
        .fn<(batch: unknown) => Promise<unknown>>()
        .mockResolvedValue({ created: [{ ...instance, id: 'generated' }], errors }),
    }
    const query = 'id=job&name=Tokyo'
    expect(await (await workflowRequest(flow, `${query}&action=create`)).text()).toBe('job')
    const params = { name: 'Tokyo' }
    expect(flow.create).toHaveBeenCalledWith({ id: 'job', params })
    const retention = { successRetention: 86_400_000, errorRetention: 172_800_000 }
    await workflowRequest(flow, `${query}&action=create&retention=1&locality=1`)
    expect(flow.create).toHaveBeenLastCalledWith({
      id: 'job',
      params,
      retention,
      locationHint: 'apac-ne',
    })
    expect(
      await (await workflowRequest(flow, `${query}&action=batch&retention=1&locality=1`)).json(),
    ).toEqual(errors)
    expect(flow.createBatch).toHaveBeenCalledWith({
      instances: [{ id: 'job', params, retention, locationHint: 'apac-ne' }, { params }],
    })
    const output = { message: 'x'.repeat(8193) }
    const error = { name: 'Failure', message: 'failed' }
    instance.status
      .mockResolvedValueOnce({ status: 'complete', output })
      .mockResolvedValueOnce({ status: 'errored', error })
    expect(await (await workflowRequest(flow, query, 'GET')).json()).toMatchObject({
      status: 'complete',
      output,
    })
    expect(await (await workflowRequest(flow, query, 'GET')).json()).toMatchObject({
      status: 'errored',
      error,
    })
    expect(flow.get).toHaveBeenCalledWith('job')
    expect((await workflowRequest(flow, `${query}&action=event`)).status).toBe(204)
    expect(instance.sendEvent).toHaveBeenCalledWith({ type: 'greet', payload: params })
    await Promise.all(
      (['pause', 'resume', 'terminate', 'restart'] as const).map(async (action) => {
        expect((await workflowRequest(flow, `${query}&action=${action}`)).status).toBe(204)
        expect(instance[action]).toHaveBeenCalledExactlyOnceWith()
      }),
    )
    expect((await workflowRequest(flow, `${query}&action=retry`)).status).toBe(204)
    expect(instance.restart).toHaveBeenLastCalledWith({
      from: { name: 'Build greeting', count: 1, type: 'do' },
    })
    instance.status.mockResolvedValueOnce({ status: 'complete', output: { message: 42 } })
    expect(await (await workflowRequest(flow, query, 'GET')).text()).toContain('BadWire')
    expect(await (await workflowRequest(undefined, query, 'GET')).text()).toContain(
      'MissingBinding',
    )
  })
})

describe('Inbound sockets through Blood on workerd', () => {
  it('streams HTTP/2 in both directions after 100 Continue across a service binding', async () => {
    const response = await worker.fetch(new Request('https://app/service-socket?duplex'), {
      ECHO_TCP: exports.default,
    })
    expect(await response.text()).toBe('196611')
    expect(response.status).toBe(200)
  })

  it.each(['?h2', '?h2&large'])(
    'runs an HTTP/2 client and server across a service binding %s',
    async (query) => {
      const response = await worker.fetch(new Request(`https://app/service-socket${query}`), {
        ECHO_TCP: exports.default,
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('x-hints')).toBe('0')
      const streams: unknown = await response.json()
      expect(streams).toHaveLength(2)
      expect(streams).toEqual(expect.arrayContaining([1, 3]))
    },
  )

  it('connects two Blood handlers through a TCP binding and the loopback export', async () => {
    const path = 'https://app/service-socket'
    const exchange = (query = '') =>
      worker.fetch(new Request(path + query), { ECHO_TCP: exports.default })
    const expected = new TextEncoder().encode('hello 茶echo.example:9000')
    const bound = await exchange()
    expect(new Uint8Array(await bound.arrayBuffer())).toEqual(expected)
    const local = await exports.default.fetch(path + '?loopback')
    expect(new Uint8Array(await local.arrayBuffer())).toEqual(expected)
    expect((await exchange('?small')).status).toBe(413)
    expect((await worker.fetch(new Request(path), {})).status).toBe(500)
  })

  it('echoes binary data through the service binding and replies after the peer half-closes', async () => {
    const address = 'echo.example:9000'
    const socket = exports.default.connect(address, { allowHalfOpen: true })
    await socket.opened
    const data = Uint8Array.from({ length: 8192 }, (_, i) => i % 256)
    const response = new Response(socket.readable).arrayBuffer()
    const writer = socket.writable.getWriter()
    await writer.write(data)
    await writer.close()
    const bytes = new Uint8Array(await response)
    expect(bytes.subarray(0, data.length)).toEqual(data)
    expect(new TextDecoder().decode(bytes.subarray(data.length))).toBe(address)
  })

  it('reads only the delimiter budget and one probe byte from a large TCP chunk', async () => {
    const cancel = vi.fn<() => void>()
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(65))
      },
      cancel,
    })
    const writes: Uint8Array[] = []
    const writable = new WritableStream<Uint8Array>({
      write(bytes) {
        writes.push(bytes)
      },
    })
    if (!worker.connect) throw new Error('Missing connect handler')
    const dispatch = vi.spyOn(Sockets.prototype, 'run')
    try {
      await worker.connect(
        {
          protocol: 'tcp',
          readable,
          writable,
          opened: Promise.resolve({ localAddress: 'frame.example:9000' }),
          closed: Promise.resolve(),
          close: () => Promise.resolve(),
          startTls() {
            throw new Error('Unexpected socket upgrade')
          },
        },
        {},
      )
      const sizes = dispatch.mock.settledResults
        .filter((_result, i) => dispatch.mock.calls[i][0].startsWith('socket.read'))
        .map((result) => (result.type === 'fulfilled' ? result.value.byteLength : -1))
      expect(sizes).toEqual([17])
      expect(writes).toEqual([new TextEncoder().encode('long header')])
      expect(cancel).toHaveBeenCalledOnce()
      expect(readable.locked).toBe(false)
    } finally {
      dispatch.mockRestore()
    }
  })

  it('echoes separate UDP packets including an empty one until the flow ends', async () => {
    const packets = [Uint8Array.of(1, 255), new Uint8Array(), Uint8Array.of(0, 1)]
    const replies: Uint8Array[] = []
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const packet of packets) controller.enqueue(packet)
        controller.close()
      },
    })
    const writable = new WritableStream<Uint8Array>({
      write(bytes) {
        replies.push(bytes.slice())
      },
    })
    if (!worker.connect) throw new Error('Missing connect handler')
    await worker.connect(
      {
        protocol: 'udp',
        readable,
        writable,
        opened: Promise.resolve({}),
        closed: Promise.resolve(),
        close: () => Promise.resolve(),
        startTls() {
          throw new Error('No TLS for datagrams')
        },
      },
      {},
    )
    expect(replies).toEqual(packets)
    expect(readable.locked).toBe(false)
    expect(writable.locked).toBe(false)
  })
})

describe('Worker host calls on workerd', () => {
  it('only accepts WebSocket upgrades and offered subprotocols', async () => {
    expect((await call('/ws')).status).toBe(400)
    const headers = { upgrade: 'websocket', 'sec-websocket-protocol': 'other, blood.v1' }
    expect((await call('/ws?protocol=blood.v2', { headers })).status).toBe(400)
    expect((await call('/ws?protocol=blood.v1&proto%63ol=other', { headers })).status).toBe(400)
    expect((await call('/ws?protocol=%FF', { headers })).status).toBe(400)
    const response = await call('/ws?proto%63ol=blood%2Ev1', { headers })
    expect(response.status).toBe(101)
    expect(response.headers.get('sec-websocket-protocol')).toBe('blood.v1')
    const socket = response.webSocket
    if (!socket) throw new Error('Missing client')
    socket.accept()
    socket.close(1000, 'done')
  })

  it('serializes WebSocket frames, retains only connection state and propagates close reasons', async () => {
    const [a, b] = await Promise.all([openWebSocket(), openWebSocket()])
    const data = new Uint8Array(8192).fill(255)
    a.socket.send('一')
    b.socket.send('two')
    a.socket.send(data)
    a.socket.send('')
    a.socket.send('bye')
    b.socket.send('bye')
    const closes = await Promise.all([a.closed, b.closed])
    expect(closes.map(({ code, reason }) => [code, reason])).toEqual([
      [4000, 'done'],
      [4000, 'done'],
    ])
    expect(a.received).toEqual(['1:一', data, '2:'])
    expect(b.received).toEqual(['1:two'])
  })

  it('closes an overloaded WebSocket without processing queued messages concurrently', async () => {
    const gate = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<CloseEvent>()
    const delivered = Promise.withResolvers<void>()
    const events: number[] = []
    const response = upgradeWebSocket(new Headers(), new Uint8Array(), async (_, bytes) => {
      events.push(bytes[0])
      if (bytes[0] === 2) delivered.resolve()
      else await gate.promise
    })
    const socket = response.webSocket
    if (!socket) throw new Error('Missing client')
    socket.addEventListener('close', (event) => closed.resolve(event))
    socket.accept()
    try {
      for (let i = 0; i < 129; i++) socket.send('')
      expect((await closed.promise).code).toBe(1013)
      expect(events).toEqual([0])
    } finally {
      gate.resolve()
    }
    await delivered.promise
    expect(events).toEqual([0, 2])
  })

  it('checks weighted native rate limits by key and distinguishes denial from binding errors', async () => {
    expect((await call('/limited?key=account-a&k%65y=b', { method: 'POST' })).status).toBe(400)
    expect((await call('/limited?key=%ff')).status).toBe(400)
    expect((await call('/limited?key=account-a')).status).toBe(200)
    expect((await call('/limited?key=account-%61', { method: 'POST' })).status).toBe(200)
    const denied = await call('/limited?key=account-a')
    expect(denied.status).toBe(429)
    expect(denied.headers.get('cache-control')).toBe('no-store')
    expect((await call('/limited?key=account-b')).status).toBe(200)
    const missing = await worker.fetch(new Request('https://app/limited'), {})
    expect(missing.status).toBe(500)
  })

  it('checks a fresh Secrets Store value for each private greeting and never sends it back', async () => {
    const first = 'demo'.repeat(1300)
    const get = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce('second')
      .mockResolvedValueOnce('second')
      .mockRejectedValueOnce(new Error('private failure details'))
    const visit = (value: string, method = 'GET') =>
      worker.fetch(
        new Request('https://app/private', { method, headers: { Authorization: value } }),
        { ACCESS_TOKEN: { get } },
      )
    expect((await visit('Basic dummy')).status).toBe(401)
    expect((await visit('Bearer second', 'POST')).status).toBe(405)
    expect(get).not.toHaveBeenCalled()
    const ok = await visit(`Bearer ${first}`)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(await ok.text()).toBe('Hello, member!')
    const stale = await visit(`Bearer ${first}`)
    expect(stale.status).toBe(401)
    expect(stale.headers.get('www-authenticate')).toBe('Bearer')
    expect(await stale.text()).toBe('unauthorized')
    const headResponse = await visit('bearer second', 'HEAD')
    expect(headResponse.status).toBe(200)
    expect(headResponse.body).toBeNull()
    const failed = await visit('Bearer second')
    expect(failed.status).toBe(503)
    expect(await failed.text()).toBe('unavailable')
    expect(get).toHaveBeenCalledTimes(4)
  })

  it('keeps a plain environment variable separate from a Secrets Store binding', async () => {
    const headers = { authorization: 'Bearer demo' }
    const request = () => new Request('https://app/private', { headers })
    const responses = await Promise.all([
      worker.fetch(request(), {}),
      worker.fetch(request(), { ACCESS_TOKEN: 'demo' }),
      worker.fetch(request(), { ACCESS_TOKEN: { get: () => Promise.resolve('demo') } }),
    ])
    expect(responses.map((res) => res.status)).toEqual([503, 503, 200])
    for (const res of responses) expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('distinguishes a missing Hyperdrive binding from an unavailable database', async () => {
    const request = new Request('https://app/hyperdrive')
    const missing = await worker.fetch(request.clone(), {})
    expect(missing.status).toBe(404)
    const connect = vi.fn<() => never>(() => {
      throw new Error('private connection details')
    })
    const failed = await worker.fetch(request, { HYPERDRIVE: { connect } })
    expect(failed.status).toBe(503)
    expect(failed.headers.get('cache-control')).toBe('no-store')
    expect(await failed.text()).toBe('database unavailable')
    expect(connect).toHaveBeenCalledOnce()
  })

  it('reads a typed JSON binding and distinguishes absent configuration from a schema mismatch', async () => {
    const local = await call('/catalog')
    expect(await local.json()).toEqual({
      locale: 'ja-JP',
      page_size: 12,
      featured: ['tea', 'tools'],
    })
    const request = new Request('https://app/catalog')
    expect((await worker.fetch(request.clone(), {})).status).toBe(404)
    const invalid = await worker.fetch(request.clone(), {
      CATALOG: { locale: 'ja-JP', page_size: '12', featured: [] },
    })
    expect(invalid.status).toBe(422)
    const settings = { locale: 'en-GB', page_size: 20, featured: ['茶'.repeat(2048)] }
    const read = vi.fn<() => typeof settings>().mockReturnValue(settings)
    const large = await worker.fetch(request, {
      get CATALOG() {
        return read()
      },
    })
    expect(await large.json()).toEqual(settings)
    expect(read).toHaveBeenCalledOnce()
  })

  it('returns the bound Worker version and rejects malformed metadata', async () => {
    const response = await call('/version')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(env.VERSION)
    const invalid = await worker.fetch(new Request('https://app/version'), { VERSION: { id: 1 } })
    expect(invalid.status).toBe(500)
  })

  it('submits typed Pipeline records to a local stream and awaits the binding result', async () => {
    const records = [
      { name: '茶'.repeat(2048), sequence: 1 },
      { name: 'delivered', sequence: 2 },
    ]
    const body = JSON.stringify(records)
    const local = await call('/events', { method: 'POST', body })
    expect(local.status).toBe(204)
    const send = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('busy'))
    const submit = (data: string) =>
      worker.fetch(new Request('https://app/events', { method: 'POST', body: data }), {
        EVENTS: { send },
      })
    expect((await submit(body)).status).toBe(204)
    expect(send).toHaveBeenCalledExactlyOnceWith(records)
    const failed = await submit(body)
    expect(failed.status).toBe(500)
    expect(await failed.text()).toContain('CallError.Failed')
    expect((await submit('[{"name":"n","sequence":9007199254740992}]')).status).toBe(400)
    expect((await submit('[]')).status).toBe(204)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([1, 3, 5, 16])('reads a fixed binary frame in chunks of %i bytes', async (width) => {
    const frame = Uint8Array.of(100, 97, 116, 97, 58, 0, 10, 255, 58, 13, 10)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < frame.length; i += width) controller.enqueue(frame.slice(i, i + width))
        controller.close()
      },
    })
    const response = await worker.fetch(
      new Request('https://app/frame', { method: 'POST', body }),
      {},
    )
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(frame.slice(5, 9))
  })

  it.each([
    { prefix: '', status: 413, expected: [17] },
    { prefix: 'data:', status: 400, expected: [5, 4, 3] },
    { prefix: 'data:AB', status: 400, expected: [7, 2, 3] },
  ])(
    'limits Wasm reads to the frame bytes missing after "$prefix"',
    async ({ prefix, status, expected }) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (prefix) controller.enqueue(new TextEncoder().encode(prefix))
          controller.enqueue(new Uint8Array(1024 * 1024))
          controller.close()
        },
      })
      const { response, sizes } = await measuredReads(() =>
        worker.fetch(new Request('https://app/frame', { method: 'POST', body }), {}),
      )
      expect(response.status).toBe(status)
      expect(sizes).toEqual(expected)
    },
  )

  it.each(['dat', 'data:AB', 'data:ABCD\r', 'data:ABCD\r\n'])(
    'cancels a stalled frame read after %s',
    async (prefix) => {
      const cancel = vi.fn<() => void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(prefix))
        },
        cancel,
      })
      const response = await worker.fetch(
        new Request('https://app/frame', { method: 'POST', body }),
        {},
      )
      expect(response.status).toBe(408)
      expect(await response.text()).toBe('frame timed out')
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    },
  )

  it.each(['dat', 'data:AB', 'data:ABCD\r'])(
    'propagates a failed body read after %s',
    async (prefix) => {
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(prefix))
          },
          pull(controller) {
            controller.error(new Error('disconnected'))
          },
        },
        { highWaterMark: 0 },
      )
      const response = await worker.fetch(
        new Request('https://app/frame', { method: 'POST', body }),
        {},
      )
      expect(response.status).toBe(500)
      expect(await response.text()).toBe('host failure: CallError.Failed')
      expect(body.locked).toBe(false)
    },
  )

  it.each([
    ['data:pa', 400, 'short frame: 2'],
    ['data:ping\r\nextra', 400, 'invalid trailer'],
    ['x'.repeat(17), 413, 'long header'],
  ] as const)('rejects a malformed frame %s', async (body, status, text) => {
    const response = await call('/frame', { method: 'POST', body })
    expect(response.status).toBe(status)
    expect(await response.text()).toBe(text)
  })

  it.each([
    { path: '/revisions', input: 'x'.repeat(65_537), status: 413 },
    { path: '/event-log', input: '!', status: 400 },
    { path: '/event-log', input: 'false\n', status: 422 },
  ])(
    'returns $status from $path while input cleanup is still pending',
    async ({ path, input, status }) => {
      const cleanup = Promise.withResolvers<void>()
      const cancel = vi.fn<() => Promise<void>>(() => cleanup.promise)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(input))
        },
        cancel,
      })
      try {
        const request = new Request('https://app' + path, { method: 'POST', body })
        const response = await worker.fetch(request, {})
        expect(response.status).toBe(status)
        expect(cancel).toHaveBeenCalledOnce()
        expect(body.locked).toBe(false)
      } finally {
        cleanup.resolve()
      }
    },
  )

  describe('JSON event log', () => {
    const row = '{"name":"茶🍵","sequence":18446744073709551615}'
    const prefix = new TextEncoder().encode(row + '\n')

    it('applies the limit per record and preserves integer sequences', async () => {
      const body = (row + '\r\n').repeat(100) + row
      const local = await call('/event-log', { method: 'POST', body })
      expect(await local.text()).toBe('101 18446744073709551615 true')
    })

    it('reports schema and truncation errors at stream byte offsets', async () => {
      const invalid = await readEventLog(row + '\n{"name":false,"sequence":0}')
      expect(invalid.status).toBe(422)
      expect(await invalid.text()).toBe(`schema at ${prefix.length + 8}`)
      const truncated = await readEventLog(row + '\n{')
      expect(truncated.status).toBe(400)
      expect(await truncated.text()).toBe(`invalid at ${prefix.length + 1}`)
    })

    it.each([
      ['{"name":"end","sequence":2}\n{', 200, '2 2 false'],
      ['{"name":"' + 'x'.repeat(120), 413, `oversized at ${prefix.length + 128}`],
      ['!', 400, `invalid at ${prefix.length}`],
      ['false\n', 422, `schema at ${prefix.length}`],
    ] as const)('cancels without another read on %s', async (tail, status, text) => {
      const cancel = vi.fn<() => void>()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of prefix) controller.enqueue(Uint8Array.of(byte))
          controller.enqueue(new TextEncoder().encode(tail))
        },
        pull(controller) {
          controller.error(new Error('Read past the final record'))
        },
        cancel,
      })
      const response = await readEventLog(stream)
      expect(response.status).toBe(status)
      expect(await response.text()).toBe(text)
      expect(cancel).toHaveBeenCalledOnce()
      expect(stream.locked).toBe(false)
    })
  })

  it('decodes bounded JSON across UTF-8 splits and keeps encoding and schema errors distinct', async () => {
    const send = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const submit = (body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | string) =>
      worker.fetch(new Request('https://app/events', { method: 'POST', body }), {
        EVENTS: { send },
      })
    const records = [{ name: '茶🍵', sequence: 1 }]
    const encoded = new TextEncoder().encode(JSON.stringify(records))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of encoded) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    expect((await submit(stream)).status).toBe(204)
    expect(await (await submit(Uint8Array.of(0xff))).text()).toBe('expected UTF-8')
    expect(await (await submit('[{}]')).text()).toBe('expected events')
    const cancel = vi.fn<() => void>()
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(PIPELINE_MAX_BYTES + 1))
      },
      cancel,
    })
    expect((await submit(oversized)).status).toBe(413)
    expect(cancel).toHaveBeenCalledOnce()
    expect(oversized.locked).toBe(false)
    expect(send).toHaveBeenCalledExactlyOnceWith(records)
  })

  it('writes binary Analytics Engine columns up to the byte limit through Wasm', async () => {
    const writeDataPoint =
      vi.fn<
        (point: {
          indexes: ArrayBuffer[]
          blobs: [ArrayBuffer, null, ArrayBuffer]
          doubles: number[]
        }) => void
      >()
    const post = (body: Uint8Array<ArrayBuffer>) =>
      worker.fetch(new Request('https://app/metrics/bytes', { method: 'POST', body }), {
        METRICS: { writeDataPoint },
      })
    const bytes = Uint8Array.from({ length: 16384 }, (_, i) => 255 - (i % 256))
    expect((await post(bytes)).status).toBe(204)
    const [point] = writeDataPoint.mock.calls[0]
    expect(new Uint8Array(point.indexes[0])).toEqual(Uint8Array.of(255, 0))
    expect(point.blobs[0].byteLength).toBe(0)
    expect(point.blobs[1]).toBeNull()
    expect(new Uint8Array(point.blobs[2])).toEqual(bytes)
    expect(point.doubles).toEqual([-1.5, 0])
    expect((await post(new Uint8Array(16385))).status).toBe(413)
    expect(writeDataPoint).toHaveBeenCalledOnce()
    expect((await call('/metrics/bytes', { method: 'POST', body: bytes })).status).toBe(204)
  })

  it('writes Analytics Engine points and reads typed Analytics SQL results without replay', async () => {
    expect((await call('/metrics', { method: 'POST' })).status).toBe(204)
    const writeDataPoint = vi.fn<() => void>()
    const recorded = await worker.fetch(new Request('https://app/metrics', { method: 'POST' }), {
      METRICS: { writeDataPoint },
    })
    expect(recorded.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
      indexes: ['api'],
      blobs: ['/metrics', null],
      doubles: [1.5],
    })
    const result = {
      data: [{ requests: 21 }],
      rows: 1,
      statistics: { elapsed_ms: 3.5, rows_read: 21, bytes_read: 1900 },
    }
    const query = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce({ retryable: true })
      .mockRejectedValueOnce({ retryable: false })
    const read = () =>
      worker.fetch(new Request('https://app/metrics'), { ANALYTICS_SQL: { query } })
    expect(await (await read()).json()).toEqual(result)
    expect(query).toHaveBeenCalledExactlyOnceWith({
      query:
        'SELECT COUNT(*) AS requests FROM events.analyticsEngine."workers_blood_metrics" WHERE index1 = $1',
      params: ['api'],
    })
    expect((await read()).status).toBe(503)
    expect((await read()).status).toBe(502)
    expect(query).toHaveBeenCalledTimes(3)
  })

  it.each([{ rows: 2 }, { elapsed_ms: -0.25 }, { rows_read: -1 }, { bytes_read: 0.5 }])(
    'rejects inconsistent Analytics SQL results in Blood for %j',
    async ({ rows = 1, ...stats }) => {
      const query = vi.fn<() => Promise<unknown>>().mockResolvedValue({
        data: [{ requests: 21 }],
        rows,
        statistics: { elapsed_ms: 2.75, rows_read: 21, bytes_read: 1900, ...stats },
      })
      const response = await worker.fetch(new Request('https://app/metrics'), {
        ANALYTICS_SQL: { query },
      })
      expect(response.status).toBe(500)
      expect(await response.text()).toContain('BadWire')
      expect(query).toHaveBeenCalledOnce()
    },
  )

  it.each(['blue', 'green'])(
    'streams a request through the %s tenant with fixed dispatch limits',
    async (tenant) => {
      const fetch = vi.fn<(req: Request) => Response>(
        (req) =>
          new Response(req.body, {
            status: 201,
            headers: { 'x-mode': req.redirect, 'x-method': req.method },
          }),
      )
      const get = vi.fn<() => unknown>().mockReturnValue({ fetch })
      const body = Uint8Array.of(0, 1, 255, 128)
      const req = new Request(`https://app/dispatch?tenant=${tenant}`, { method: 'POST', body })
      const response = await worker.fetch(req, { DISPATCH: { get } })
      expect(response.status).toBe(201)
      expect(response.headers.get('x-mode')).toBe('manual')
      expect(response.headers.get('x-method')).toBe('POST')
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body)
      expect(get).toHaveBeenCalledExactlyOnceWith(
        `tenant-${tenant}`,
        {},
        { limits: { cpuMs: 10, subRequests: 5 } },
      )
      expect(fetch).toHaveBeenCalledOnce()
    },
  )

  it.each([
    ['', 400],
    ['tenant=blue&ten%61nt=green', 400],
    ['tenant=blue&bad=%', 400],
    ['tenant=other', 404],
  ] as const)('rejects %s before resolving a dispatch target', async (query, status) => {
    const get = vi.fn<() => unknown>()
    const response = await worker.fetch(new Request(`https://app/dispatch?${query}`), {
      DISPATCH: { get },
    })
    expect(response.status).toBe(status)
    expect(get).not.toHaveBeenCalled()
  })

  it('reports lookup and fetch failures without rerouting a tenant', async () => {
    const fetch = vi.fn<() => Promise<Response>>().mockRejectedValue(new Error('Worker not found'))
    const get = vi
      .fn<() => unknown>()
      .mockImplementationOnce(() => {
        throw new Error('Missing script')
      })
      .mockReturnValue({ fetch })
    const invoke = () =>
      worker.fetch(new Request('https://app/dispatch?tenant=blue'), { DISPATCH: { get } })
    expect((await invoke()).status).toBe(500)
    expect(fetch).not.toHaveBeenCalled()
    expect((await invoke()).status).toBe(500)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('forwards RPC streams from a loopback service and a Durable Object', async () => {
    const [greeting, binary] = await Promise.all([call('/rpc-stream'), call('/rpc-stream?object')])
    expect(greeting.status).toBe(200)
    expect(await greeting.text()).toBe('Welcome, 緑茶!')
    expect(binary.status).toBe(200)
    const bytes = await binary.bytes()
    expect(bytes.byteLength).toBe(192 * 1024)
    expect(bytes.every((byte, i) => byte === (i & 255))).toBe(true)
  })

  it('preserves HTTP metadata and an absent or streaming body from Durable Object RPC', async () => {
    const snapshot = await call('/rpc-stream?object&response')
    expect(snapshot.status).toBe(200)
    expect(snapshot.headers.get('x-snapshot-size')).toBe('196608')
    const bytes = await snapshot.bytes()
    expect(bytes.byteLength).toBe(196608)
    expect(bytes.every((byte, i) => byte === (i & 255))).toBe(true)
    const empty = await call('/rpc-stream?object&response&empty')
    expect(empty.status).toBe(204)
    expect(empty.headers.get('x-snapshot-size')).toBe('0')
    expect(empty.body).toBeNull()
  })

  it('invokes a Durable Object RPC method with a Request through FetchClient', async () => {
    const response = await call('/rpc-client?object&item=%E8%8C%B6', {
      headers: { 'x-label': 'tea' },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      method: 'GET',
      item: '茶',
      label: 'tea',
      object: exports.Echo.idFromName('example').toString(),
    })
  })

  it('forwards a buffered HTTP response from a Blood RPC method', async () => {
    const response = await call('/rpc-stream?response')
    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Rendered')
    expect(response.headers.get('x-rendered-by')).toBe('greeter')
    expect(await response.text()).toBe('Welcome, 緑茶!')
  })

  it.each([
    ['/rpc-stream', 200, new Response(null).statusText, null],
    ['/rpc-stream?response', 201, 'Rendered', 'greeter'],
    ['/rpc-client', 202, 'Relayed', 'POST'],
  ] as const)(
    'passes the request stream through Blood RPC before the upload ends on %s',
    async (route, status, statusText, renderer) => {
      const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(32768).fill(37))
          ready.resolve(controller)
        },
      })
      const req = new Request('https://app' + route, { method: 'POST', body: input })
      const response = await worker.fetch(req, env, { exports })
      expect(response.status).toBe(status)
      expect(response.statusText).toBe(statusText)
      expect(response.headers.get('x-rendered-by')).toBe(renderer)
      if (!response.body) throw new Error('Expected an RPC stream')
      const controller = await ready.promise
      const data = new Uint8Array(32770)
      let size = 0
      await response.body.pipeTo(
        new WritableStream<Uint8Array>({
          write(chunk) {
            if (size === 0) {
              expect(chunk.length).toBeGreaterThan(0)
              controller.enqueue(Uint8Array.of(0, 255))
              controller.close()
            }
            data.set(chunk, size)
            size += chunk.length
          },
        }),
      )
      expect(size).toBe(data.length)
      expect(data.subarray(0, 32768).every((byte) => byte === 37)).toBe(true)
      expect(data.subarray(32768)).toEqual(Uint8Array.of(0, 255))
    },
  )

  it('sends a stream as the only argument of a Durable Object RPC returning JSON', async () => {
    const body = new Uint8Array(196608).fill(9)
    const response = await call('/rpc-stream?object', { method: 'POST', body })
    expect(response.status).toBe(200)
    expect(await response.json()).toBe(body.byteLength)
  })

  it('propagates Blood handler failures over RPC without affecting the next invocation', async () => {
    const error: unknown = await exports
      .Greeter({ props: {} })
      .greet('Blood')
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ message: 'Missing prefix', remote: true })
    const configured = exports.Greeter({ props: { prefix: 'Hello' } })
    expect(await configured.greet('Blood')).toBe('Hello, Blood!')
  })

  it('keeps parallel RPC calls and props isolated across fresh Wasm instances', async () => {
    const greetings = Array.from({ length: 12 }, (_, i) => ({
      prefix: `ようこそ ${i}`,
      name: i === 0 ? '雪'.repeat(4096) : `Blood ${i}`,
    }))
    const result = await Promise.all(
      greetings.map(({ prefix, name }) => exports.Greeter({ props: { prefix } }).greet(name)),
    )
    expect(result).toEqual(greetings.map(({ prefix, name }) => `${prefix}, ${name}!`))
  })

  it('uses the native loopback service with isolated props for each invocation', async () => {
    const hello = await call('/loopback')
    expect(await hello.text()).toBe('Hello, Blood!')
    const welcome = await worker.fetch(new Request('https://app/rpc'), env, {
      props: { prefix: 'Welcome' },
      exports,
    })
    expect(await welcome.text()).toBe('Welcome, Blood!')
    const greet = vi.fn<(name: string) => string>().mockReturnValue('Hi')
    const remote = await worker.fetch(new Request('https://app/rpc'), {
      GREETER: { greet, fetch: globalThis.fetch },
    })
    expect(await remote.text()).toBe('Hi')
    expect(greet).toHaveBeenCalledExactlyOnceWith('Blood')
    expect((await worker.fetch(new Request('https://app/rpc'), {})).status).toBe(500)
  })

  it('reports invalid TCP addresses as host failures', async () => {
    const req = new Request('https://app/socket')
    expect((await worker.fetch(req, { ECHO_ADDRESS: 'invalid' })).status).toBe(500)
  })

  it('records Tail outcomes in producer order without storing request or log contents', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const getUnredacted = vi.fn<() => unknown>()
    const events = [
      {
        scriptName: 'dispatch',
        eventTimestamp: 1700000000123,
        cpuTime: 0,
        wallTime: 15,
        executionModel: 'stateless',
        scriptVersion: { tag: 'edge' },
        diagnosticsChannelEvents: [
          { timestamp: 1700000000123, channel: 'orders', message: { size: 3 } },
        ],
        outcome: 'ok',
        event: {
          request: { method: 'GET', url: 'https://app/REDACTED', getUnredacted },
          response: { status: 503 },
        },
        logs: [{ timestamp: 1700000000124, level: 'warn', message: ['sample', { count: 1 }] }],
        exceptions: [],
      },
      {
        scriptName: 'tenant',
        eventTimestamp: 1700000000125,
        outcome: 'exception',
        event: { response: { status: 200 } },
        logs: [],
        exceptions: [{ timestamp: 1700000000126, name: 'Error', message: 'deferred job' }],
      },
      {
        scriptName: null,
        eventTimestamp: null,
        outcome: 'unknown',
        event: null,
        logs: [],
        exceptions: [],
      },
    ]
    await worker.tail(events, { METRICS: { writeDataPoint } })
    expect(writeDataPoint.mock.calls).toEqual([
      [{ indexes: ['tail'], blobs: ['dispatch', 'ok', 'edge'], doubles: [503, 1, 0, 0, 15, 1] }],
      [{ indexes: ['tail'], blobs: ['tenant', 'exception'], doubles: [200, 0, 1] }],
      [{ indexes: ['tail'], blobs: [null, 'unknown'], doubles: [0, 0, 0] }],
    ])
    expect(getUnredacted).not.toHaveBeenCalled()
    await worker.tail(events, env)
    await expect(worker.tail(events, {})).rejects.toThrow('tail metrics failed')
  })

  it('validates the entire Tail batch before writing the first metric', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const target = { METRICS: { writeDataPoint } }
    const item = {
      scriptName: 'first',
      eventTimestamp: 0,
      outcome: 'ok',
      event: null,
      logs: [],
      exceptions: [],
    }
    const invalid = { ...item, event: { response: { status: '200' } } }
    await worker.tail([], target)
    await expect(worker.tail([item, invalid], target)).rejects.toThrow('invalid tail events')
    await expect(
      worker.tail([item, { ...item, scriptName: '茶'.repeat(5461) }], target),
    ).rejects.toThrow('tail metrics failed')
    await expect(
      worker.tail(
        Array.from({ length: 251 }, () => item),
        target,
      ),
    ).rejects.toThrow('tail metrics failed')
    await expect(
      worker.tail([item, { ...item, eventTimestamp: Number.NaN }], target),
    ).rejects.toThrow('Invalid tail event timestamp')
    await expect(worker.tail([item, { ...item, cpuTime: Number.NaN }], target)).rejects.toThrow(
      'Invalid tail execution time',
    )
    await expect(worker.tail([item, { ...item, wallTime: -1 }], target)).rejects.toThrow(
      'Invalid tail execution time',
    )
    expect(writeDataPoint).not.toHaveBeenCalled()
    const scriptName = 'é'.repeat(8191)
    await worker.tail([...Array.from({ length: 249 }, () => item), { ...item, scriptName }], target)
    expect(writeDataPoint).toHaveBeenCalledTimes(250)
    expect(writeDataPoint).toHaveBeenLastCalledWith({
      indexes: ['tail'],
      blobs: [scriptName, 'ok'],
      doubles: [0, 0, 0],
    })
  })

  it('forwards noRetry to the active scheduled controller before a task fails', async () => {
    const options = { cron: '0 0 * * *', scheduledTime: 1740000000123 }
    const controller = createScheduledController(options)
    const noRetry = vi.spyOn(controller, 'noRetry')
    await expect(worker.scheduled(controller, {})).rejects.toThrow('record failed')
    expect(noRetry).toHaveBeenCalledOnce()
    await expect(worker.scheduled(options, env)).rejects.toThrow('noRetry failed')
  })

  it('dispatches scheduled events and surfaces failures', async () => {
    const event = { cron: '*/5 * * * *', scheduledTime: 1740000000123 }
    await worker.scheduled(event, env)
    expect(await env.KV.get('last-cron')).toBe(
      JSON.stringify({ cron: event.cron, scheduled_time_ms: event.scheduledTime }),
    )
    await expect(worker.scheduled(event, {})).rejects.toThrow('record failed')
    await expect(worker.scheduled({ ...event, scheduledTime: -1 }, env)).rejects.toThrow(
      'Invalid scheduled',
    )
  })

  it('runs a separate Blood task with waitUntil and propagates pass-through errors', async () => {
    const ctx = createExecutionContext()
    const response = await worker.fetch(new Request('https://app/task'), env, ctx)
    expect(await response.text()).toBe('queued')
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('last-task')).toBe('complete')
    await expect(
      worker.fetch(new Request('https://app/pass'), env, createExecutionContext()),
    ).rejects.toThrow('delegate to origin')
  })

  it('does not execute a Blood task after the context rejected its registration', async () => {
    const put = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const unused = vi.fn<() => void>()
    const KV = { get: unused, list: unused, put, delete: unused }
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>(() => {
      throw new Error('context closed')
    })
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const request = new Request('https://app/task', { method: 'POST', body })
    const response = await worker.fetch(request, { KV }, { waitUntil })
    expect(response.status).toBe(500)
    expect(waitUntil).toHaveBeenCalledOnce()
    await waitUntil.mock.calls[0]?.[0]
    expect(cancel).toHaveBeenCalledOnce()
    expect(put).not.toHaveBeenCalled()
  })

  it('reads the original request stream in waitUntil and propagates a failed collection', async () => {
    const ctx = createExecutionContext()
    const payload = 'a'.repeat(8193)
    const queued = await worker.fetch(taskRequest(payload), env, ctx)
    expect(await queued.text()).toBe('queued')
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('last-task')).toBe(payload)
    const rejected = createExecutionContext()
    await worker.fetch(taskRequest('x'.repeat(65537)), env, rejected)
    await expect(waitOnExecutionContext(rejected)).rejects.toThrow('task body failed')
    expect(await env.KV.get('last-task')).toBe(payload)
  })

  it('collects an exact binary limit and cancels the first chunk that would cross it', async () => {
    const bytes = Uint8Array.from({ length: 65536 }, (_, i) => i % 256)
    const exact = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 4095))
        c.enqueue(new Uint8Array())
        c.enqueue(bytes.slice(4095, 4097))
        c.enqueue(bytes.slice(4097))
        c.close()
      },
    })
    const first = createExecutionContext()
    expect((await worker.fetch(taskRequest(exact), env, first)).status).toBe(200)
    await waitOnExecutionContext(first)
    expect(await env.KV.get('last-task', 'arrayBuffer')).toStrictEqual(bytes.buffer)
    const cancel = vi.fn<() => void>()
    const oversized = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Uint8Array.of(255))
        c.enqueue(bytes.slice())
      },
      cancel,
    })
    const second = createExecutionContext()
    expect((await worker.fetch(taskRequest(oversized), env, second)).status).toBe(200)
    await expect(waitOnExecutionContext(second)).rejects.toThrow('65537 bytes exceeds limit')
    expect(cancel).toHaveBeenCalledOnce()
    expect(oversized.locked).toBe(false)
    expect(await env.KV.get('last-task', 'arrayBuffer')).toStrictEqual(bytes.buffer)
  })

  it('reads typed request metadata without including unrelated properties', async () => {
    const cf = {
      colo: 'CDG',
      country: 'FR',
      isEUCountry: '1',
      continent: 'EU',
      region: 'Île-de-France',
      regionCode: 'IDF',
      city: 'Paris',
      postalCode: '75001',
      metroCode: '001',
      latitude: '48.85660',
      longitude: '2.35220',
      timezone: 'Europe/Paris',
      asn: 64512,
      asOrganization: 'Example',
      httpProtocol: 'HTTP/3',
      requestPriority: 'weight=192',
      clientAcceptEncoding: 'br, gzip',
      clientQuicRtt: 17.5,
      edgeL4: { deliveryRate: 123456 },
      hostMetadata: { tenant: 'store' },
    }
    const init = { method: 'GET', cf }
    const response = await worker.fetch(new Request('https://app/request-metadata', init), env)
    expect(await response.json()).toEqual({
      colo: 'CDG',
      country: 'FR',
      is_eu_country: true,
      continent: 'EU',
      region: 'Île-de-France',
      region_code: 'IDF',
      city: 'Paris',
      postal_code: '75001',
      metro_code: '001',
      latitude: '48.85660',
      longitude: '2.35220',
      timezone: 'Europe/Paris',
      asn: 64512,
      as_organization: 'Example',
      http_protocol: 'HTTP/3',
      request_priority: 'weight=192',
      client_accept_encoding: 'br, gzip',
      client_quic_rtt_ms: 17.5,
      delivery_rate_bytes_per_sec: 123456,
    })
  })

  it('retains zero RTT and explicit false independently from missing request metadata', async () => {
    const cf = { clientTcpRtt: 0, isEUCountry: false, country: null, edgeL4: { deliveryRate: 0 } }
    const init = { method: 'GET', cf }
    const response = await worker.fetch(new Request('https://app/request-metadata', init), env)
    expect(await response.json()).toEqual({
      client_tcp_rtt_ms: 0,
      is_eu_country: false,
      delivery_rate_bytes_per_sec: 0,
    })
    const local = await worker.fetch(new Request('https://app/request-metadata'), env)
    expect(await local.json()).toBeNull()
  })

  it('reads incoming properties, invokes service bindings and addresses a real named object', async () => {
    const init = { method: 'GET', cf: { country: 'JP', asn: 123 } }
    const req = new Request('https://app/country', init)
    expect(await (await worker.fetch(req, env)).text()).toBe('JP')
    const service = await worker.fetch(new Request('https://app/service'), {
      SERVICE: exports.default,
    })
    expect(await service.text()).toBe('ok')
    expect((await worker.fetch(new Request('https://app/service'), {})).status).toBe(500)
    const echo = await call('/echo')
    expect(await echo.text()).toBe('/echo')
    expect(echo.headers.get('x-object-id')).toBe(exports.Echo.idFromName('example').toString())
  })

  it('sends typed JSON through fetch and decodes full-width integers and text errors', async () => {
    const result = await sendJson(async (req) => {
      expect(req.method).toBe('POST')
      expect(req.url).toBe('https://internal/events')
      expect(req.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(await req.text()).toBe('{"name":"茶","sequence":18446744073709551615}')
      return new Response('{"version":18446744073709551614}', { status: 201 })
    })
    expect(result.status).toBe(200)
    expect(await result.text()).toBe('18446744073709551614')
    const busy = await sendJson(() => new Response('処理中', { status: 503 }))
    expect(busy.status).toBe(503)
    expect(await busy.text()).toBe('処理中')
  })

  it.each(['/service', '/stream'])('sets outgoing cache rules on one %s request', async (path) => {
    const fetch = vi.fn<(req: Request) => Response>((req) =>
      Response.json('cf' in req ? (req.cf ?? {}) : {}),
    )
    const bindings = { SERVICE: { fetch } }
    const configured = await worker.fetch(new Request(`https://app${path}?cache=asset`), bindings)
    expect(await configured.json()).toEqual({
      cacheEverything: true,
      cacheKey: 'https://assets.example/site.css',
      cacheTags: ['assets', 'css'],
      cacheTtl: 60,
      cacheTtlByStatus: { '200-299': 3600, 404: 0, '500-599': -1 },
      vary: {
        default: { action: 'bypass' },
        headers: {
          accept: { action: 'normalize', media_types: ['text/css', 'text/plain'] },
          'accept-language': { action: 'normalize', languages: ['ja', 'en'] },
          'x-theme': { action: 'passthrough' },
        },
      },
      originRangeRequests: 'on',
      polish: 'lossless',
      webp: true,
      resolveOverride: 'origin.example',
      scrapeShield: false,
      apps: false,
    })
    const plain = await worker.fetch(new Request(`https://app${path}`), bindings)
    expect(await plain.json()).toEqual({})
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('sends a resized image and its overlay without requiring an Images binding', async () => {
    const fetch = vi.fn<(input: Request) => Response>(() => new Response('resized'))
    const req = new Request('https://app/service?resize')
    const result = await worker.fetch(req, { SERVICE: { fetch } })
    expect(await result.text()).toBe('resized')
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][0]).toHaveProperty('cf', {
      image: {
        width: 320,
        height: 180,
        fit: 'pad',
        background: 'rgba(20,40,60,0.4980392156862745)',
        dpr: 1.5,
        format: 'webp',
        quality: 85,
        anim: false,
        metadata: 'none',
        draw: [
          {
            url: 'https://assets.example/logo.png',
            width: 48,
            right: 0,
            bottom: 8,
            opacity: 0.75,
            repeat: 'x',
            composite: 'over',
          },
        ],
      },
    })
  })

  it('requests gRPC-Web conversion without changing the streaming frame', async () => {
    const frame = Uint8Array.of(0, 0, 0, 0, 3, 10, 1, 65)
    const req = new Request('https://app/stream?grpc', {
      method: 'POST',
      headers: { 'content-type': 'application/grpc-web+proto' },
      body: frame,
    })
    const fetch = vi.fn<(input: Request) => Response>((input) => new Response(input.body))
    const result = await worker.fetch(req, { SERVICE: { fetch } })
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(frame)
    expect(fetch).toHaveBeenCalledOnce()
    const [input] = fetch.mock.calls[0]
    expect(input.headers.get('content-type')).toBe('application/grpc-web+proto')
    expect(input).toHaveProperty('cf', { grpcWeb: 'convert' })
  })

  it.each([
    ['/service', 'no-store'],
    ['/stream', 'no-cache'],
  ])('passes the fetch cache mode through Blood on %s', async (path, cache) => {
    const request = new Request(`https://app${path}?cache=${cache}`)
    const fetch = vi.fn<(req: Request) => Response>((req) => new Response(req.cache))
    const response = await worker.fetch(request, { SERVICE: { fetch } })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(cache)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('preserves binary service responses larger than the Wasm receive buffer', async () => {
    const bytes = Uint8Array.from({ length: 131071 }, (_, i) => (i * 37) & 255)
    const fetch = vi.fn<() => Response>(
      () =>
        new Response(bytes, {
          status: 201,
          statusText: 'Copied',
          headers: { 'content-type': 'application/octet-stream', 'x-origin': 'store' },
        }),
    )
    const response = await worker.fetch(new Request('https://app/service'), { SERVICE: { fetch } })
    expect(fetch).toHaveBeenCalledOnce()
    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Copied')
    expect(response.headers.get('x-origin')).toBe('store')
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    const received = new Uint8Array(await response.arrayBuffer())
    expect(received.length).toBe(bytes.length)
    expect(received.every((byte, i) => byte === bytes[i])).toBe(true)
  })

  it.each([
    ['/service', 'Added'],
    ['/service', 'Created here'],
    ['/stream', 'Added'],
    ['/stream', 'Created here'],
  ])('preserves upstream status text across Blood on %s: %s', async (path, statusText) => {
    const response = await worker.fetch(new Request(`https://app${path}`), {
      SERVICE: { fetch: () => new Response('payload', { status: 201, statusText }) },
    })
    expect(response.status).toBe(201)
    expect(response.statusText).toBe(statusText)
    expect(await response.text()).toBe('payload')
  })

  it.each(['buffered', 'stream'])(
    'limits a %s response by byte count and keeps the head',
    async (preview) => {
      const get = (text: string) =>
        worker.fetch(new Request(`https://app/stream?preview=${preview}`), {
          SERVICE: {
            fetch: () =>
              new Response(text, { status: 201, statusText: 'Ready', headers: { 'x-id': 'item' } }),
          },
        })
      const response = await get('茶!')
      expect(response.status).toBe(201)
      expect(response.statusText).toBe('Ready')
      expect(response.headers.get('x-id')).toBe('item')
      expect(await response.text()).toBe('茶!')
      const failed = await get('茶!!')
      expect(failed.status).toBe(413)
      expect(await failed.text()).toBe('too large')
    },
  )

  it('rejects a zero stream handle before sending a bodyless request', async () => {
    const fetch = vi.fn<(req: Request) => Response>(() => new Response(null, { status: 204 }))
    const service = { SERVICE: { fetch } }
    const post = (query: string) =>
      worker.fetch(new Request('https://app/stream' + query, { method: 'POST' }), service)
    const invalid = await post('?stream=0')
    expect(invalid.status).toBe(400)
    expect(await invalid.text()).toBe('invalid stream')
    expect(fetch).not.toHaveBeenCalled()
    expect((await post('')).status).toBe(204)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each(['GET', 'HEAD'])(
    'rejects a buffered %s body before calling the destination',
    async (method) => {
      const fetch = vi.fn<(req: Request) => Response>(() => new Response(null, { status: 204 }))
      const service = { SERVICE: { fetch } }
      const request = new Request('https://app/service?body=payload', { method })
      const response = await worker.fetch(request, service)
      expect(response.status).toBe(400)
      expect(await response.text()).toBe(method === 'HEAD' ? '' : 'invalid upstream request')
      expect(fetch).not.toHaveBeenCalled()
      const valid = new Request('https://app/service?body=', { method })
      expect((await worker.fetch(valid, service)).status).toBe(204)
      expect(fetch).toHaveBeenCalledOnce()
    },
  )

  it.each(['drop', 'prefix'])(
    'releases generated output and its pending input after %s',
    async (reply) => {
      const cancel = vi.fn<() => void>()
      const input = new ReadableStream<Uint8Array>({ cancel })
      const req = new Request(`https://app/upload?reply=${reply}`, { method: 'POST', body: input })
      const response = await worker.fetch(req, {})
      expect(response.status).toBe(reply === 'drop' ? 204 : 200)
      expect(await response.text()).toBe(reply === 'drop' ? '' : 'begin:')
      expect(cancel).toHaveBeenCalledOnce()
      expect(input.locked).toBe(false)
    },
  )

  it('keeps generated response input available until the client reads the last chunk', async () => {
    const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const cancel = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>({ start: started.resolve, cancel })
    const req = new Request('https://app/upload?reply=stream', { method: 'POST', body: input })
    const response = await worker.fetch(req, {})
    const controller = await started.promise
    controller.enqueue(new TextEncoder().encode('late'))
    controller.close()
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new TextEncoder().encode('begin:late:end'),
    )
    expect(cancel).not.toHaveBeenCalled()
    expect(input.locked).toBe(false)
  })

  it.each(['', '&length=11'])(
    'releases a blocked input when the client cancels a generated response %s',
    async (query) => {
      const cancel = vi.fn<() => void>()
      const input = new ReadableStream<Uint8Array>({ cancel })
      const req = new Request(`https://app/upload?reply=stream${query}`, {
        method: 'POST',
        body: input,
      })
      const response = await worker.fetch(req, {})
      const reader = response.body?.getReader()
      if (!reader) throw new Error('missing generated response')
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('begin:')
      await reader.cancel()
      reader.releaseLock()
      await vi.waitFor(() => {
        expect(cancel).toHaveBeenCalledOnce()
        expect(input.locked).toBe(false)
      })
    },
  )

  it('splits a stream at exact byte offsets into sized R2 uploads without Wasm reads', async () => {
    const bytes = new TextEncoder().encode('tea🍵雪')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const request = new Request('https://app/upload?split', { method: 'POST', body })
    const { response, sizes } = await measuredReads(() => worker.fetch(request, env))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([4, 4, 2])
    expect(sizes).toEqual([])
    expect(body.locked).toBe(false)
    await Promise.all(
      [0, 1, 2].map(async (index) => {
        const obj = await env.BUCKET.get(`chunk-${index}`)
        expect(await obj?.arrayBuffer()).toEqual(bytes.slice(index * 4, index * 4 + 4).buffer)
      }),
    )
  })

  it.each([0, 10])(
    'stores a %i-byte stream with an explicit length without reading it into Wasm',
    async (length) => {
      const bytes = new TextEncoder().encode('tea🍵雪').subarray(0, length)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
          controller.close()
        },
      })
      const req = new Request(`https://app/upload?fixed&store&length=${length}`, {
        method: 'POST',
        body,
      })
      const { response, sizes } = await measuredReads(() => worker.fetch(req, env))
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(String(length))
      const stored = await env.BUCKET.get('upload')
      expect(await stored?.arrayBuffer()).toEqual(bytes.slice().buffer)
      expect(sizes).toEqual([])
    },
  )

  it.each([2, 4])(
    'signals a byte length mismatch when a 3-byte stream declares %i',
    async (length) => {
      const req = new Request(`https://app/upload?fixed&reply=stream&length=${length}`, {
        method: 'POST',
        body: '茶',
      })
      const response = await worker.fetch(req, env)
      expect(response.status).toBe(200)
      await expect(response.arrayBuffer()).rejects.toThrow(/declared length/u)
    },
  )

  it('cancels the fixed-length source if the response consumer stops', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(7))
      },
      cancel,
    })
    const req = new Request('https://app/upload?fixed&reply=stream&length=6', {
      method: 'POST',
      body,
    })
    const response = await worker.fetch(req, env)
    const reader = response.body?.getReader()
    expect((await reader?.read())?.value).toEqual(Uint8Array.of(7))
    await reader?.cancel()
    reader?.releaseLock()
    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    })
  })

  it('stores a generated R2 object with a known UTF-8 byte length without Wasm reads', async () => {
    const request = new Request('https://app/upload?store&length=13', {
      method: 'POST',
      body: '茶',
    })
    const { response, sizes } = await measuredReads(() => worker.fetch(request, env))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('13')
    expect(await (await env.BUCKET.get('upload'))?.text()).toBe('begin:茶:end')
    expect(sizes).toEqual([])
  })

  it('distinguishes an empty generated R2 object from an unspecified length', async () => {
    const response = await call('/upload?store&empty&length=0', { method: 'POST' })
    expect(await response.text()).toBe('0')
    expect(await (await env.BUCKET.get('upload'))?.text()).toBe('')
  })

  it('rejects a generated R2 upload without a known length', async () => {
    const response = await call('/upload?store', { method: 'POST', body: '茶' })
    expect(response.status).toBe(500)
    expect(await env.BUCKET.head('upload')).toBeNull()
  })

  it.each([12, 14])('fails a 13-byte generated body with declared length %i', async (length) => {
    const request = new Request(`https://app/upload?reply=stream&length=${length}`, {
      method: 'POST',
      body: '茶',
    })
    const response = await worker.fetch(request, env)
    expect(response.status).toBe(200)
    await expect(response.arrayBuffer()).rejects.toThrow(/declared length/u)
  })

  it('pipes a binary upload between generated chunks without reading it into Wasm', async () => {
    const bytes = Uint8Array.from({ length: 196608 }, (_, i) => i % 251)
    const request = new Request('https://app/upload', { method: 'POST', body: bytes })
    const { response, sizes } = await measuredReads(() =>
      worker.fetch(request, {
        SERVICE: { fetch: async (req: Request) => new Response(await req.arrayBuffer()) },
      }),
    )
    expect(response.status).toBe(200)
    const result = new Uint8Array(await response.arrayBuffer())
    expect(new TextDecoder().decode(result.subarray(0, 6))).toBe('begin:')
    expect(result.subarray(6, -4)).toEqual(bytes)
    expect(new TextDecoder().decode(result.subarray(-4))).toBe(':end')
    expect(sizes).toEqual([])
  })

  it('streams a generated prefix before the rest of the input exists', async () => {
    const gate = Promise.withResolvers<void>()
    const input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await gate.promise
        controller.enqueue(new TextEncoder().encode('middle'))
        controller.close()
      },
    })
    let first = ''
    const request = new Request('https://app/upload', { method: 'POST', body: input })
    const response = await worker.fetch(request, {
      SERVICE: {
        async fetch(req: Request) {
          if (!req.body) throw new Error('missing upload')
          const decoder = new TextDecoder()
          let suffix = ''
          await req.body.pipeTo(
            new WritableStream<Uint8Array>({
              write(value) {
                if (first) suffix += decoder.decode(value)
                else {
                  first = decoder.decode(value)
                  gate.resolve()
                }
              },
            }),
          )
          return new Response(suffix)
        },
      },
    })
    expect(first).toBe('begin:')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('middle:end')
  })

  it('aborts the upstream read when the Blood body producer fails', async () => {
    let received = ''
    const response = await worker.fetch(new Request('https://app/upload?fail=1'), {
      SERVICE: {
        async fetch(req: Request) {
          if (!req.body) throw new Error('missing upload')
          const reader = req.body.getReader()
          received = new TextDecoder().decode((await reader.read()).value)
          await reader.read()
          return new Response('unexpected completion')
        },
      },
    })
    expect(received).toBe('begin:')
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('upstream error')
  })

  it('serves HEAD without a body for buffered, incremental and forwarded responses', async () => {
    const buffered = await worker.fetch(head('/missing'), {})
    expect(buffered.status).toBe(404)
    expect(buffered.body).toBeNull()
    const chunks = await worker.fetch(head('/chunks?length=11'), {})
    expect(chunks.status).toBe(200)
    expect(chunks.body).toBeNull()
    expect(chunks.headers.get('content-type')).toContain('text/plain')
    const cancel = vi.fn<() => void>()
    const upstream = new ReadableStream<Uint8Array>({ cancel })
    const response = await worker.fetch(head('/stream'), {
      SERVICE: { fetch: () => new Response(upstream, { headers: { etag: 'test' } }) },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('etag')).toBe('test')
    expect(response.body).toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels unread request bytes after the service rejects the forwarded upload', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const request = new Request('https://app/stream', { method: 'POST', body })
    const fetch = vi.fn<() => Promise<Response>>().mockRejectedValue(new Error('unavailable'))
    const response = await worker.fetch(request, { SERVICE: { fetch } })
    expect(response.status).toBe(500)
    expect(fetch).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('forwards incoming and upstream streams and supports incremental writes', async () => {
    const input = new Uint8Array(131072).fill(127)
    const req = new Request('https://app/stream', { method: 'POST', body: input })
    const response = await worker.fetch(req, {
      SERVICE: {
        fetch(request: Request) {
          return new Response(request.body, { status: 201 })
        },
      },
    })
    expect(response.status).toBe(201)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(input)
    expect(await (await call('/chunks')).text()).toBe('firstsecond')
  })

  it('streams events, keepalives and ID resets without HTTP framing in the body', async () => {
    const response = await call('/sse')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.has('content-length')).toBe(false)
    expect(await response.text()).toBe(
      'event: update\nid: 42\nretry: 1500\ndata: 雪\ndata: 🌱\n\n: keepalive\n\nid: \ndata: done\n\n',
    )
  })

  it('reads server-sent events across UTF-8 and CRLF splits without dispatching partial data', async () => {
    const wire =
      '\uFEFFid: 42\r\nevent: update\r\ndata: 茶🍵\r\ndata: hot\r\n\r\n: beat\n\ndata: ok\n\ndata: incomplete'
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const response = await readEvents(body)
    expect(response.headers.get('x-complete')).toBe('true')
    expect(await response.json()).toEqual(['update:42:茶🍵\nhot', 'message:42:ok'])
    expect(body.locked).toBe(false)
  })

  it('stops inside the current event chunk and cancels the open body once', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: ok\n\ndata: [DONE]\n\ndata: ignored\n\n'),
        )
      },
      cancel,
    })
    const response = await readEvents(body)
    expect(response.headers.get('x-complete')).toBe('false')
    expect(await response.json()).toEqual(['message::ok'])
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('keeps event decoding errors separate from failed reads and cancellation', async () => {
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'))
    const invalid = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(...new TextEncoder().encode('data: '), 255, 10, 10))
      },
      cancel,
    })
    expect((await readEvents(invalid)).status).toBe(400)
    expect(cancel).toHaveBeenCalledOnce()
    expect(invalid.locked).toBe(false)
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('read failed'))
      },
    })
    expect((await readEvents(broken)).status).toBe(502)
    expect(broken.locked).toBe(false)
  })

  it('publishes an exact Content-Length for a split fixed-length response', async () => {
    const response = await call('/chunks?length=11')
    expect(response.headers.get('content-length')).toBe('11')
    expect(await response.text()).toBe('firstsecond')
  })

  it.each([0, 10, 12])(
    'rejects an 11-byte response when the declared length is %i',
    async (length) => {
      const response = await worker.fetch(new Request(`https://app/chunks?length=${length}`), env)
      expect(response.status).toBe(200)
      await expect(response.text()).rejects.toThrow(/declared length/u)
    },
  )

  it('forwards a public asset while filling a named cache for the next anonymous request', async () => {
    const url = 'https://example.com/stream?cache=defer&id=fresh'
    const content = '🍵'.repeat(17_000)
    const fetch = vi
      .fn<() => Response>()
      .mockImplementationOnce(
        () =>
          new Response(content, {
            headers: {
              'cache-control': 'public, max-age=60',
              'x-origin': 'first',
              'cache-tag': 'assets',
            },
          }),
      )
      .mockImplementation(
        () =>
          new Response('personal', {
            headers: { 'cache-control': 'public, max-age=60' },
          }),
      )
    const bindings = { SERVICE: { fetch } }
    const ctx = createExecutionContext()
    const response = await worker.fetch(new Request(url), bindings, ctx)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-origin')).toBe('first')
    expect(response.headers.get('cache-tag')).toBe('assets')
    expect(await response.text()).toBe(content)
    await waitOnExecutionContext(ctx)
    const hit = await worker.fetch(new Request(url), bindings)
    expect(hit.headers.get('x-origin')).toBe('first')
    expect(hit.headers.has('cache-tag')).toBe(false)
    expect(await hit.text()).toBe(content)
    expect(fetch).toHaveBeenCalledOnce()
    await Promise.all(
      ['authorization', 'cookie', 'range', 'cache-control'].map(async (key) => {
        const personal = await worker.fetch(
          new Request(url, { headers: { [key]: 'private' } }),
          bindings,
        )
        expect(await personal.text()).toBe('personal')
      }),
    )
    expect(fetch).toHaveBeenCalledTimes(5)
    expect(await (await worker.fetch(new Request(url), bindings)).text()).toBe(content)
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('returns a deferred cache response before a slow write settles and reports failure through waitUntil', async () => {
    const url = 'https://example.com/stream?cache=defer&id=slow'
    const ctx = createExecutionContext()
    const gate = Promise.withResolvers<void>()
    const put = vi.fn<Cache['put']>().mockImplementation(async (_key, response) => {
      expect(await response.text()).toBe('available')
      await gate.promise
      throw new Error('cache unavailable')
    })
    const open = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      put,
      match: vi.fn<Cache['match']>().mockResolvedValue(undefined),
    })
    vi.stubGlobal('caches', { open })
    try {
      const response = await worker.fetch(
        new Request(url),
        {
          SERVICE: {
            fetch: () =>
              new Response('available', { headers: { 'cache-control': 'public, max-age=60' } }),
          },
        },
        ctx,
      )
      expect(await response.text()).toBe('available')
      expect(put).toHaveBeenCalledOnce()
      expect(open).toHaveBeenCalledWith('assets')
      gate.resolve()
      await expect(waitOnExecutionContext(ctx)).rejects.toThrow('cache unavailable')
    } finally {
      gate.resolve()
      vi.unstubAllGlobals()
    }
  })

  it('cancels the shared input if a deferred cache write cannot be registered', async () => {
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ cancel })
    const SERVICE = {
      fetch: () => new Response(source, { headers: { 'cache-control': 'public, max-age=60' } }),
    }
    const response = await worker.fetch(
      new Request('https://example.com/stream?cache=defer&id=missing-ctx'),
      { SERVICE },
    )
    expect(response.status).toBe(500)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('bypasses shared storage for private assets and rejects ambiguous cache modes', async () => {
    const url = 'https://example.com/stream?cache=defer&id=private'
    const fetch = vi
      .fn<() => Response>()
      .mockImplementation(
        () => new Response('private', { headers: { 'cache-control': 'private, max-age=60' } }),
      )
    const bindings = { SERVICE: { fetch } }
    expect((await worker.fetch(new Request(url, { method: 'POST' }), bindings)).status).toBe(405)
    expect((await worker.fetch(new Request(url + '&cache=1'), bindings)).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
    expect(await (await worker.fetch(new Request(url), bindings)).text()).toBe('private')
    expect(await (await worker.fetch(new Request(url), bindings)).text()).toBe('private')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('moves an upstream body into Cache and streams the hit to the client', async () => {
    const response = await worker.fetch(new Request('https://example.com/stream?cache=1'), {
      SERVICE: {
        fetch: () =>
          new Response('from upstream', { headers: { 'cache-control': 'public, max-age=60' } }),
      },
    })
    expect(await response.text()).toBe('from upstream')
    expect(
      (
        await worker.fetch(new Request('https://example.com/stream?cache=1', { method: 'POST' }), {
          SERVICE: { fetch: () => new Response('invalid') },
        })
      ).status,
    ).toBe(500)
  })

  it.each([
    ['POST', 200, 'Origin'],
    ['GET', 206, 'Accept'],
    ['GET', 200, 'Origin, *'],
  ] as const)('cancels a rejected cache stream for %s %i Vary %s', async (method, status, vary) => {
    const cleanup = Promise.withResolvers<void>()
    const cancel = vi.fn<() => Promise<void>>(() => cleanup.promise)
    const upstream = new ReadableStream<Uint8Array>({ cancel })
    try {
      const response = await worker.fetch(
        new Request('https://example.com/stream?cache=1', { method }),
        {
          SERVICE: { fetch: () => new Response(upstream, { status, headers: { vary } }) },
        },
      )
      expect(response.status).toBe(500)
      expect(cancel).toHaveBeenCalledOnce()
      expect(upstream.locked).toBe(false)
    } finally {
      cleanup.resolve()
    }
  })

  it('cancels the upstream body if the cache rejects the write before reading', async () => {
    const cleanup = Promise.withResolvers<void>()
    const cancel = vi.fn<() => Promise<void>>(() => cleanup.promise)
    const upstream = new ReadableStream<Uint8Array>({ cancel })
    const put = vi.fn<Cache['put']>().mockRejectedValue(new Error('cache unavailable'))
    vi.stubGlobal('caches', { default: { put } })
    try {
      const response = await worker.fetch(new Request('https://example.com/stream?cache=1'), {
        SERVICE: { fetch: () => new Response(upstream) },
      })
      expect(response.status).toBe(500)
      expect(put).toHaveBeenCalledOnce()
      expect(cancel).toHaveBeenCalledOnce()
      expect(upstream.locked).toBe(false)
    } finally {
      cleanup.resolve()
      vi.unstubAllGlobals()
    }
  })

  it('returns conditional and partial responses from the same cached entry', async () => {
    const path = '/cache?name=documents'
    const cache = await caches.open('documents')
    const modified = 'Wed, 21 Oct 2015 07:28:00 GMT'
    await cache.put(
      'http://example.com' + path,
      new Response('abcdef', {
        headers: {
          'cache-control': 'public, max-age=60',
          'content-length': '6',
          'last-modified': modified,
          etag: '"doc"',
        },
      }),
    )
    const match = (headers: Record<string, string>) => call(path, { method: 'POST', headers })
    const conditions: Record<string, string>[] = [
      { 'if-none-match': '"old", W/"doc"' },
      { 'if-none-match': '"doc"', range: 'bytes=1-3' },
      { 'if-modified-since': modified },
    ]
    await Promise.all(
      conditions.map(async (condition) => {
        const hit = await match(condition)
        expect(hit.status).toBe(304)
        expect(hit.headers.get('etag')).toBe('"doc"')
        expect(await hit.text()).toBe('')
      }),
    )
    const ranges = [
      ['bytes=1-3', 'bytes 1-3/6', 'bcd'],
      ['bytes=3-', 'bytes 3-5/6', 'def'],
      ['bytes=-2', 'bytes 4-5/6', 'ef'],
      ['bytes=4-10', 'bytes 4-5/6', 'ef'],
    ] as const
    await Promise.all(
      ranges.map(async ([range, contentRange, body]) => {
        const hit = await match({ range })
        expect(hit.status).toBe(206)
        expect(hit.headers.get('content-range')).toBe(contentRange)
        expect(hit.headers.get('content-length')).toBe(String(body.length))
        expect(await hit.text()).toBe(body)
      }),
    )
    const outside = await match({ range: 'bytes=6-' })
    expect(outside.status).toBe(416)
    expect(outside.headers.get('content-range')).toBe('bytes */6')
    expect(await outside.text()).toBe('')
    const full = await match({ 'if-none-match': '"old"' })
    expect(full.status).toBe(200)
    expect(await full.text()).toBe('abcdef')
  })

  it.each(['/cache', '/cache?name=photos'])('uses the Workers cache at %s', async (path) => {
    const hit = await call(path)
    expect(hit.headers.has('cache-tag')).toBe(false)
    expect(await hit.text()).toBe('cached')
    const body = '茶'.repeat(4096)
    expect(await (await call(path, { method: 'POST', body })).text()).toBe('cached')
    const part = await call(path, { method: 'POST', body, headers: { Range: 'bytes=1-3' } })
    expect(part.status).toBe(206)
    expect(await part.text()).toBe('ach')
    expect((await call(path, { method: 'DELETE', body })).status).toBe(204)
    expect((await call(path, { method: 'POST' })).status).toBe(404)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeResponse, encodeRequest, encodeResponse } from './abi.ts'
import { runCacheCall, runEdgeCacheCall } from './cache.ts'
import { Invocation, json, MissingBinding } from './invocation.ts'

const url = 'https://example.com/item?id=2'
const ctx = new Invocation({})

function stubCache() {
  return {
    put: vi.fn<Cache['put']>().mockResolvedValue(undefined),
    match: vi.fn<Cache['match']>().mockResolvedValue(undefined),
    delete: vi.fn<Cache['delete']>().mockResolvedValue(false),
  }
}

function stubCaches() {
  const cache = stubCache()
  const named = stubCache()
  const open = vi.fn<(name: string) => Promise<typeof named>>().mockResolvedValue(named)
  vi.stubGlobal('caches', { default: cache, open })
  return { cache, named, open }
}

async function putBody(value = Uint8Array.of(0, 255)) {
  const request = await encodeRequest(new Request(url, { headers: { 'x-key': 'abc' } }))
  const response = await encodeResponse(
    new Response(value, {
      status: 201,
      headers: { 'cache-control': 'public', 'Cache-Tag': 'assets' },
    }),
  )
  const body = new Uint8Array(request.length + response.length)
  body.set(request)
  body.set(response, request.length)
  return { body, args: { name: null, request_len: request.length } }
}

afterEach(() => vi.unstubAllGlobals())

describe('runCacheCall', () => {
  it('rejects a partially consumed hit without exposing its remaining bytes', async () => {
    const { cache } = stubCaches()
    const event = new Invocation({})
    const cancel = vi.fn<() => void>()
    const hit = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1))
        },
        cancel,
      }),
    )
    const reader = hit.body?.getReader()
    await reader?.read()
    reader?.releaseLock()
    cache.match.mockResolvedValueOnce(hit)
    const req = await encodeRequest(new Request(url))
    await expect(runCacheCall('cache.stream', {}, req, event)).rejects.toThrow('consumed')
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => event.streams.take(1)).toThrow('Unknown stream')
  })

  it('transfers a stream to both the named cache and client without waiting for the write', async () => {
    const { open, named } = stubCaches()
    const tasks: (() => Promise<unknown>)[] = []
    const { args, body } = await putBody(new Uint8Array())
    const event = new Invocation({})
    const signal = new AbortController().signal
    const data = new Uint8Array([0, 0xff, 1])
    const source = new Response(data).body
    if (!source) throw new Error('Missing source stream')
    const { id: stream } = event.streams.add(source, signal)
    const result = await runCacheCall(
      'cache.defer',
      { ...args, stream, name: 'items' },
      body,
      event,
      (task) => {
        tasks.push(task)
        return 0
      },
    )
    expect(open).toHaveBeenCalledWith('items')
    expect(result).toEqual(json({ id: 2 }))
    expect(() => event.streams.take(stream)).toThrow('Unknown stream')
    expect(event.streams.signal(2)).toBe(signal)
    expect(tasks).toHaveLength(1)
    expect(named.put).not.toHaveBeenCalled()
    expect(await new Response(event.streams.take(2)).bytes()).toEqual(data)
    await tasks[0]()
    const [key, stored] = named.put.mock.calls[0]
    expect(key).toMatchObject({ url, method: 'GET' })
    expect(stored.status).toBe(201)
    expect(stored.headers.get('cache-control')).toBe('public')
    expect(stored.headers.get('cache-tag')).toBe('assets')
    expect(await stored.bytes()).toEqual(data)
  })

  it('keeps buffered bytes in the original response without creating a client stream', async () => {
    const { cache } = stubCaches()
    const { args, body } = await putBody()
    const event = new Invocation({})
    const tasks: Promise<unknown>[] = []
    expect(
      await runCacheCall('cache.defer', args, body, event, (task) => {
        tasks.push(task())
        return 0
      }),
    ).toEqual(json(null))
    await Promise.all(tasks)
    expect(await cache.put.mock.calls[0][1].bytes()).toEqual(Uint8Array.of(0, 255))
    expect(() => event.streams.take(1)).toThrow('Unknown stream')
  })

  it('cancels both copies on registration failure before writing to cache', async () => {
    const { cache } = stubCaches()
    const { args, body } = await putBody(new Uint8Array())
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const event = new Invocation({})
    const { id: stream } = event.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    await expect(
      runCacheCall('cache.defer', { ...args, stream }, body, event, () => -1),
    ).rejects.toThrow('Cache write registration failed')
    expect(cancel).toHaveBeenCalledOnce()
    expect(cache.put).not.toHaveBeenCalled()
    expect(() => event.streams.take(stream)).toThrow('Unknown stream')
    expect(() => event.streams.take(2)).toThrow('Unknown stream')
  })

  it('reports a rejected write to the registered task without destroying the client branch', async () => {
    const { cache } = stubCaches()
    const { args, body } = await putBody(new Uint8Array())
    const event = new Invocation({})
    const tasks: Promise<unknown>[] = []
    const source = new Response('tea').body
    if (!source) throw new Error('Missing source stream')
    const { id: stream } = event.streams.add(source)
    cache.put.mockRejectedValue(new Error('storage unavailable'))
    await runCacheCall('cache.defer', { ...args, stream }, body, event, (task) => {
      tasks.push(task())
      return 0
    })
    await Promise.all([
      expect(tasks[0]).rejects.toThrow('storage unavailable'),
      expect(new Response(event.streams.take(2)).text()).resolves.toBe('tea'),
    ])
    expect(cache.put.mock.calls[0][1].bodyUsed).toBe(true)
  })

  it('puts both WKB1 envelopes in the default cache', async () => {
    const { cache, open } = stubCaches()
    const { body, args } = await putBody()
    const put = runCacheCall('cache.put', args, body, ctx)
    body.fill(1)
    expect(await put).toEqual(json(true))
    expect(open).not.toHaveBeenCalled()
    expect(cache.put).toHaveBeenCalledOnce()
    const [key, response] = cache.put.mock.calls[0]
    expect(key).toBeInstanceOf(Request)
    expect(key).toMatchObject({ url, method: 'GET' })
    expect(new Request(key).headers.get('x-key')).toBe('abc')
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('public')
    expect(response.headers.get('cache-tag')).toBe('assets')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255]))
  })

  it('uses a named cache for put, match and delete and forwards ignoreMethod', async () => {
    const { named: cache, open } = stubCaches()
    const { body, args } = await putBody()
    await runCacheCall('cache.put', { ...args, name: 'assets' }, body, ctx)
    cache.match.mockResolvedValueOnce(cache.put.mock.calls[0][1])
    cache.delete.mockResolvedValueOnce(true)
    const post = await encodeRequest(new Request(url, { method: 'POST' }))
    const opts = { name: 'assets', ignore_method: true }
    const hit = decodeResponse(await runCacheCall('cache.match', opts, post, ctx))
    expect(hit.status).toBe(201)
    expect(hit.headers.get('cache-control')).toBe('public')
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(new Uint8Array([0, 255]))
    expect(await runCacheCall('cache.delete', opts, post, ctx)).toEqual(json(true))
    expect(open.mock.calls).toEqual([['assets'], ['assets'], ['assets']])
    for (const call of [cache.match, cache.delete]) {
      expect(call).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url }), {
        ignoreMethod: true,
      })
    }
  })

  it('reports missing entries separately from runtime failures', async () => {
    const { cache, open } = stubCaches()
    const request = await encodeRequest(new Request(url))
    expect(await runCacheCall('cache.match', {}, request, ctx)).toEqual(json(false))
    expect(await runCacheCall('cache.delete', {}, request, ctx)).toEqual(json(false))
    expect(open).not.toHaveBeenCalled()
    for (const call of [cache.match, cache.delete]) {
      expect(call).toHaveBeenCalledWith(expect.any(Request), { ignoreMethod: false })
    }
    open.mockRejectedValueOnce(new Error('open failed'))
    await expect(runCacheCall('cache.match', { name: 'broken' }, request, ctx)).rejects.toThrow(
      'open failed',
    )
    cache.match.mockRejectedValueOnce(new Error('match failed'))
    await expect(runCacheCall('cache.match', {}, request, ctx)).rejects.toThrow('match failed')
    cache.delete.mockRejectedValueOnce(new Error('delete failed'))
    await expect(runCacheCall('cache.delete', {}, request, ctx)).rejects.toThrow('delete failed')
    cache.put.mockRejectedValueOnce(new Error('not cacheable'))
    const { body, args } = await putBody()
    await expect(runCacheCall('cache.put', args, body, ctx)).rejects.toThrow('not cacheable')
  })

  it.each([
    ['split', 'Invalid cache request length'],
    ['decode', 'Unexpected response stream'],
    ['open', 'open failed'],
    ['put', 'put failed'],
  ])('releases transferred cache input after %s fails', async (stage, failure) => {
    const { open, named } = stubCaches()
    const { body, args } = await putBody(stage === 'decode' ? Uint8Array.of(1) : new Uint8Array())
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    if (stage === 'open') open.mockRejectedValueOnce(new Error('open failed'))
    if (stage === 'put') named.put.mockRejectedValueOnce(new Error('put failed'))
    if (stage === 'split') args.request_len = 0
    await expect(
      runCacheCall('cache.put', { ...args, name: 'assets', stream }, body, ctx),
    ).rejects.toThrow(failure)
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(stream)).toThrow('Unknown stream')
  })

  it('leaves a reader acquired by a failing cache with its owner', async () => {
    const { cache } = stubCaches()
    const { body, args } = await putBody(new Uint8Array())
    const cancel = vi.fn<() => void>()
    const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    let owner: ReadableStreamDefaultReader<Uint8Array> | undefined
    cache.put.mockImplementationOnce((_request, response) => {
      owner = response.body?.getReader()
      return Promise.reject(new Error('failed after lock'))
    })
    await expect(runCacheCall('cache.put', { ...args, stream }, body, ctx)).rejects.toThrow(
      'failed after lock',
    )
    expect(cancel).not.toHaveBeenCalled()
    await owner?.cancel()
    owner?.releaseLock()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('rejects malformed envelopes and options before dispatching cache operations', async () => {
    const { cache } = stubCaches()
    const { body, args } = await putBody()
    const request = body.subarray(0, args.request_len)
    await expect(runCacheCall('cache.put', {}, body, ctx)).rejects.toThrow('request length')
    await expect(runCacheCall('cache.put', args, body.subarray(0, -1), ctx)).rejects.toThrow(
      'ABI truncated',
    )
    await expect(runCacheCall('cache.match', { name: 1 }, request, ctx)).rejects.toThrow(
      'namespace',
    )
    await expect(
      runCacheCall('cache.delete', { ignore_method: 'false' }, request, ctx),
    ).rejects.toThrow('ignoreMethod')
    await expect(runCacheCall('cache.unknown', {}, request, ctx)).rejects.toThrow(
      'Unknown cache operation',
    )
    expect(cache.put).not.toHaveBeenCalled()
    expect(cache.match).not.toHaveBeenCalled()
    expect(cache.delete).not.toHaveBeenCalled()
  })
})

describe('runEdgeCacheCall', () => {
  const body = new TextEncoder().encode('{"tags":["tea"]}')

  it('sends each operation to its own method', async () => {
    const purge = vi.fn<(options: unknown) => Promise<unknown>>()
    const invalidate = vi.fn<(options: unknown) => Promise<unknown>>()
    purge.mockResolvedValue({ success: true })
    invalidate.mockResolvedValue({ success: false, errors: [{ message: 'no' }, { code: 1 }] })
    const cache = { purge, invalidate }
    expect(await runEdgeCacheCall('edgeCache.purge', cache, body)).toEqual(json(true))
    expect(purge).toHaveBeenCalledExactlyOnceWith({ tags: ['tea'] })
    expect(invalidate).not.toHaveBeenCalled()
    await expect(runEdgeCacheCall('edgeCache.invalidate', cache, body)).rejects.toThrow(/^no$/)
  })

  it('says so when it has no reason or no cache', async () => {
    const purge = vi.fn<() => Promise<unknown>>().mockResolvedValue({ success: false })
    await expect(runEdgeCacheCall('edgeCache.purge', { purge }, body)).rejects.toThrow('refused')
    await expect(runEdgeCacheCall('edgeCache.purge', undefined, body)).rejects.toThrow(
      MissingBinding,
    )
  })
})

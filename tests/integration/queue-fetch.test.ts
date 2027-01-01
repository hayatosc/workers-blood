import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  reset,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as queueWire from '../../js/queue.ts'
import { runDurableCall } from '../../js/durable.ts'
import { Invocation, json } from '../../js/invocation.ts'
import { WebSocketConnection } from '../../js/websocket.ts'
import { createWorker } from '../../js/worker.ts'
import mod from '../../examples/queue-fetch/dist/app.wasm'
import worker from '../../examples/queue-fetch/worker.ts'

afterEach(reset)

async function deliveredJobs() {
  const { keys } = await env.KV.list({ prefix: 'q:' })
  const values = await Promise.all(keys.map(({ name }) => env.KV.get(name)))
  return values.toSorted((a, b) => (a === b ? 0 : String(a) < String(b) ? -1 : 1))
}

const auditRequest = () =>
  new Request('https://app/audit/rejected', { method: 'POST', body: 'ignore' })

const auditBinding = (put: () => Promise<void>) => ({
  put,
  get: vi.fn<() => Promise<null>>(),
  delete: vi.fn<() => Promise<void>>(),
  list: vi.fn<() => Promise<unknown>>(),
})

async function describeJob(query: string): Promise<unknown> {
  const response = await exports.default.fetch(`https://app/job?${query}`)
  expect(response.status).toBe(200)
  return response.json()
}

describe('queue-fetch Worker on real workerd (Vitest)', () => {
  it('routes typed RPC and fetch to named, restored and unique Durable Objects', async () => {
    const url = 'https://app/job?'
    const call = (query: string) => exports.default.fetch(url + query)
    const named = exports.JobObject.idFromName('abc').toString()
    const description = await call('name=abc&task=publish')
    expect(description.status).toBe(200)
    expect(description.headers.get('cache-control')).toBe('no-store')
    expect(await description.json()).toEqual({
      id: named,
      task: 'publish',
    })
    expect(await (await call(`id=${named}&fetch`)).text()).toBe(named)
    const unique = await (await call('fetch')).text()
    expect(unique).toMatch(/^[0-9a-f]{64}$/)
    expect(unique).not.toBe(named)
    expect(await (await call(`id=${unique}`)).json()).toEqual({ id: unique, task: 'inspect' })
    expect((await call('id=invalid')).status).toBe(500)
    expect((await call(`id=${'0'.repeat(64)}`)).status).toBe(500)
  })

  it('reads the active object alarm over Blood RPC after eviction', async () => {
    const name = 'rpc-alarm'
    const id = exports.JobObject.idFromName(name).toString()
    const at = Date.now() + 3_600_000
    const url = `https://app/job/alarm?name=${name}`
    expect((await exports.default.fetch(url, { method: 'PUT', body: String(at) })).status).toBe(204)
    await evictDurableObject(exports.JobObject.getByName(name))
    expect(await describeJob(`id=${id}`)).toEqual({ id, task: 'inspect', scheduled_time_ms: at })
    expect(await describeJob('name=rpc-other')).toEqual({
      id: exports.JobObject.idFromName('rpc-other').toString(),
      task: 'inspect',
    })
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect(await describeJob(`name=${name}`)).toEqual({ id, task: 'inspect' })
  })

  it('dispatches object HTTP requests to Blood with isolated identities', async () => {
    const names = ['blue', 'green', 'blue', 'orange']
    const replies = await Promise.all(
      names.map(async (name) => {
        const stub = exports.JobObject.getByName(name)
        const response = await stub.fetch('https://object/job?id=spoofed')
        expect(response.status).toBe(200)
        return response.text()
      }),
    )
    expect(replies).toEqual(names.map((name) => exports.JobObject.idFromName(name).toString()))
    const stub = exports.JobObject.getByName('blue')
    const head = await stub.fetch('https://object/job', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect((await stub.fetch('https://object/audit/key')).status).toBe(404)
    expect((await stub.fetch('https://object/job', { method: 'POST' })).status).toBe(405)
  })

  it('lists SQLite keys in UTF-8 byte order within the original bounds in both directions', async () => {
    await runInDurableObject(
      exports.JobObject.getByName('key-ranges'),
      async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const keys = ['a', 'a\0b', 'a/', 'a/0', 'a/茶', 'a/\uE000', 'a/🍵', 'b']
        for (const key of keys.toReversed()) state.storage.kv.put(key, { key })
        const list = (args: Record<string, unknown>) =>
          runDurableCall(
            'durable.storage.listKeys',
            { prefix: '', limit: 10, reverse: false, ...args },
            new Uint8Array(),
            invocation,
          )
        expect(await list({})).toEqual(json(keys))
        expect(await list({ limit: 2 ** 31 - 1 })).toEqual(json(keys))
        expect(() => [...state.storage.kv.list({ limit: 2 ** 31 })]).toThrow(TypeError)
        expect(await list({ start: 'a', end: 'a/' })).toEqual(json(['a', 'a\0b']))
        expect(await list({ start_after: 'a', end: 'a/' })).toEqual(json(['a\0b']))
        expect(
          await list({ prefix: 'a/', start_after: 'a/0', end: 'a/🍵', reverse: true }),
        ).toEqual(json(['a/\uE000', 'a/茶']))
        expect(await list({ prefix: 'a/', limit: 2, reverse: true })).toEqual(
          json(['a/🍵', 'a/\uE000']),
        )
      },
    )
  })

  it('replaces a pending alarm, records one forced delivery and respects cancellation', async () => {
    const url = 'https://app/job/alarm?name=timer'
    const stub = exports.JobObject.getByName('timer')
    const set = (time: number) => exports.default.fetch(url, { method: 'PUT', body: String(time) })
    const get = async (): Promise<unknown> => (await exports.default.fetch(url)).json()
    const at = Date.now() + 3_600_000
    expect(await get()).toEqual({ scheduled_time_ms: null, last: null })
    expect((await set(at)).status).toBe(204)
    expect((await set(at + 123)).status).toBe(204)
    expect(await get()).toEqual({ scheduled_time_ms: at + 123, last: null })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(false)
    expect(await get()).toEqual({ scheduled_time_ms: null, last: { info: null } })
    expect((await set(at)).status).toBe(204)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect(await runDurableObjectAlarm(stub)).toBe(false)
    expect(await get()).toEqual({ scheduled_time_ms: null, last: { info: null } })
  })

  it('round-trips the last whole millisecond within the signed nanosecond range', async () => {
    const url = 'https://app/job/alarm?name=last'
    const time = 9_223_372_036_854
    try {
      const result = await exports.default.fetch(url, { method: 'PUT', body: String(time) })
      expect(result.status).toBe(204)
      expect(await (await exports.default.fetch(url)).json()).toEqual({
        scheduled_time_ms: time,
        last: null,
      })
    } finally {
      await exports.default.fetch(url, { method: 'DELETE' })
    }
  })

  it.each([
    '-1',
    '0',
    '1.25',
    '9223372036855',
    '9007199254740991',
    '9007199254740992',
    '0 true',
    'null',
  ])('leaves the object unscheduled for malformed time %s', async (body) => {
    const url = 'https://app/job/alarm?name=invalid'
    const result = await exports.default.fetch(url, { method: 'PUT', body })
    expect(result.status).toBe(400)
    expect(await (await exports.default.fetch(url)).json()).toEqual({
      scheduled_time_ms: null,
      last: null,
    })
  })

  it('admits exactly one of eight concurrent conditional result writers', async () => {
    const url = 'https://app/job/result?name=race'
    const candidates = Array.from({ length: 8 }, (_, i) => Uint8Array.of(0, i, 255))
    const results = await Promise.all(
      candidates.map(async (body) => {
        const response = await exports.default.fetch(url, {
          method: 'PUT',
          headers: { 'If-None-Match': '*' },
          body,
        })
        await response.arrayBuffer()
        return response.status
      }),
    )
    expect(results.filter((status) => status === 201)).toHaveLength(1)
    expect(results.filter((status) => status === 412)).toHaveLength(7)
    const winner = await exports.default.fetch(url)
    expect(winner.status).toBe(200)
    expect(new Uint8Array(await winner.arrayBuffer())).toEqual(candidates[results.indexOf(201)])
  })

  it('paginates named results without exposing alarm keys, default results or other objects', async () => {
    const list = 'https://app/job/results?name=index'
    const base = 'https://app/job/result?name=index'
    const stub = exports.JobObject.getByName('index')
    const first = Array.from({ length: 19 }, (_, i) => `report-${100 + i}`)
    await runInDurableObject(stub, (_instance, state) => {
      const { kv } = state.storage
      kv.put('alarm', { counter: 3 })
      kv.put('result', new Uint8Array())
      kv.put('result/other', new Uint8Array())
      for (const key of first) kv.put(`result/${key}`, new Uint8Array())
    })
    const middle = 'report-茶 +&/#'
    const last = 'report-🍵'
    const item = (key: string) => `${base}&key=${encodeURIComponent(key)}`
    const put = (key: string) =>
      exports.default.fetch(item(key), {
        method: 'PUT',
        body: key,
        headers: { 'If-None-Match': '*' },
      })
    expect((await put(middle)).status).toBe(201)
    expect((await put(last)).status).toBe(201)
    expect((await put(middle)).status).toBe(412)
    await evictDurableObject(stub)
    const stored = await exports.default.fetch(item(middle))
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(new TextEncoder().encode(middle))
    const page = async (query = ''): Promise<unknown> =>
      (await exports.default.fetch(`${list}&prefix=report-${query}`)).json()
    expect(await page()).toEqual({ keys: [...first, middle], cursor: middle })
    expect(await page('&reverse=1')).toEqual({
      keys: [last, middle, ...first.slice(1).toReversed()],
      cursor: first[1],
    })
    expect(await page(`&reverse=1&cursor=${first[1]}`)).toEqual({ keys: [first[0]], cursor: null })
    expect((await exports.default.fetch(item(middle), { method: 'DELETE' })).status).toBe(204)
    expect(await page(`&cursor=${encodeURIComponent(middle)}`)).toEqual({
      keys: [last],
      cursor: null,
    })
    expect(await page()).toEqual({ keys: [...first, last], cursor: null })
    const response = await exports.default.fetch(list)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ keys: ['other', ...first], cursor: first[18] })
    expect(
      await (await exports.default.fetch('https://app/job/results?name=other')).json(),
    ).toEqual({
      keys: [],
      cursor: null,
    })
  })

  it.each(['cursor=', 'reverse=2', 'prefix=x&cursor=y', 'prefix=a&prefix=b', 'cursor=%ff'])(
    'rejects an invalid result range %s',
    async (query) => {
      const url = `https://app/job/results?name=empty&${query}`
      expect((await exports.default.fetch(url)).status).toBe(400)
    },
  )

  it('rejects repeated and empty result keys before changing the default result', async () => {
    const url = 'https://app/job/result?name=empty'
    const put = (query: string) =>
      exports.default.fetch(`${url}&${query}`, { method: 'PUT', body: 'bad' })
    expect((await put('key=')).status).toBe(400)
    expect((await put('key=a&%6Bey=b')).status).toBe(400)
    expect((await exports.default.fetch(url)).status).toBe(404)
    expect(
      (await exports.default.fetch('https://app/job/results?name=empty', { method: 'POST' }))
        .status,
    ).toBe(405)
  })

  it('persists large and empty results across object requests and isolates decoded names', async () => {
    const url = 'https://app/job/result?name=%E8%8C%B6%2B1'
    const other = 'https://app/job/result?name=%E8%8C%B6+1'
    const body = Uint8Array.from({ length: 65_537 }, (_, i) => i % 251)
    expect((await exports.default.fetch(url, { method: 'PUT', body })).status).toBe(204)
    const stored = await exports.JobObject.getByName('茶+1').fetch('https://object/job/result')
    expect(stored.headers.get('content-type')).toBe('application/octet-stream')
    expect(stored.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(body)
    const head = await exports.default.fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect((await exports.default.fetch(other)).status).toBe(404)
    expect((await exports.default.fetch(url, { method: 'PUT', body: '' })).status).toBe(204)
    const empty = await exports.default.fetch(url)
    expect(empty.status).toBe(200)
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
    const duplicate = await exports.default.fetch(url, {
      method: 'PUT',
      headers: { 'If-None-Match': '*' },
      body: 'overwrite',
    })
    expect(duplicate.status).toBe(412)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect((await exports.default.fetch(url)).status).toBe(404)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(404)
  })

  it.each(['', 'name=', 'name=a&name=b', 'name=a&%6Eame=a', 'name=%ff'])(
    'requires one valid job result name for %s',
    async (query) => {
      const res = await exports.default.fetch(`https://app/job/result?${query}`, {
        method: 'PUT',
        body: 'data',
      })
      expect(res.status).toBe(400)
    },
  )

  it('rejects unsupported write conditions without creating a result', async () => {
    const url = 'https://app/job/result?name=invalid'
    const put = (headers: HeadersInit) =>
      exports.default.fetch(url, { method: 'PUT', headers, body: 'data' })
    expect((await put({ 'If-Match': '*' })).status).toBe(400)
    expect((await put({ 'If-None-Match': '"specific"' })).status).toBe(400)
    expect((await exports.default.fetch(url)).status).toBe(404)
  })

  it('reads native queue backlog metrics and observes delivery to the local KV consumer', async () => {
    await env.JOBS.send('metrics', { contentType: 'text' })
    const req = new Request('https://app/metrics')
    const response = await worker.fetch(req, env)
    expect(response.status).toBe(200)
    const metrics: unknown = await response.json()
    if (
      !metrics ||
      typeof metrics !== 'object' ||
      !('backlog_count' in metrics) ||
      !('backlog_bytes' in metrics) ||
      !('oldest_message_timestamp_ms' in metrics)
    )
      throw new Error('missing metrics')
    expect(metrics.backlog_count).toBeGreaterThan(0)
    expect(metrics.backlog_bytes).toBeGreaterThanOrEqual(7)
    expect(metrics.oldest_message_timestamp_ms).toBeGreaterThan(0)
    expect((await worker.fetch(new Request('https://app/metrics'), {})).status).toBe(500)
    await expect.poll(deliveredJobs, { timeout: 4000 }).toEqual(['metrics'])
    const empty = await worker.fetch(new Request('https://app/metrics'), env)
    expect(await empty.json()).toMatchObject({ backlog_count: 0, backlog_bytes: 0 })
  })

  it('writes to KV asynchronously via ExecutionContext.waitUntil', async () => {
    const ctx = createExecutionContext()
    const res = await worker.fetch(
      new Request('http://example.com/audit/bg-key-1', {
        method: 'POST',
        body: 'audit-value',
      }),
      env,
      ctx,
    )
    expect(res.status).toBe(202)
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('bg-key-1')).toBe('audit-value')
  })

  it('defers deletion of the decoded audit key and refuses an absent namespace', async () => {
    const key = 'audit/雪 + notes'
    const url = `https://app/audit/${encodeURIComponent(key)}`
    await env.KV.put(key, 'old')
    const ctx = createExecutionContext()
    const queued = await worker.fetch(new Request(url, { method: 'DELETE' }), env, ctx)
    expect(queued.status).toBe(202)
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get(key)).toBeNull()
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>()
    const missing = await worker.fetch(new Request(url, { method: 'DELETE' }), {}, { waitUntil })
    expect(missing.status).toBe(500)
    const invalid = await worker.fetch(
      new Request('https://app/audit/%FF', { method: 'DELETE' }),
      env,
      { waitUntil },
    )
    expect(invalid.status).toBe(400)
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('does not accept a background write without its binding or a working execution context', async () => {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>()
    const missing = await worker.fetch(auditRequest(), {}, { waitUntil })
    expect(missing.status).toBe(500)
    expect(await missing.text()).toBe('background binding unavailable')
    expect(waitUntil).not.toHaveBeenCalled()
    const put = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const KV = auditBinding(put)
    const noContext = await worker.fetch(auditRequest(), { KV })
    expect(noContext.status).toBe(500)
    expect(await noContext.text()).toBe('background registration failed')
    waitUntil.mockImplementation(() => {
      throw new Error('context closed')
    })
    const closed = await worker.fetch(auditRequest(), { KV }, { waitUntil })
    expect(closed.status).toBe(500)
    expect(waitUntil).toHaveBeenCalledOnce()
    expect(put).not.toHaveBeenCalled()
  })

  it('does not start a background fetch if waitUntil is unavailable', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null))
    try {
      const request = new Request(
        'https://app/proxy?url=https://upstream.example.test/check&background=1',
      )
      expect((await worker.fetch(request, env)).status).toBe(500)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
    }
  })

  it('cancels the unused fetch body inside the waitUntil task', async () => {
    const cancel = vi.fn<() => void>()
    const pull = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
    try {
      const ctx = createExecutionContext()
      const request = new Request(
        'https://app/proxy?url=https://upstream.example.test/report&background=1',
      )
      const result = await worker.fetch(request, env, ctx)
      expect(result.status).toBe(202)
      await waitOnExecutionContext(ctx)
      expect(fetch).toHaveBeenCalledOnce()
      expect(pull).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      fetch.mockRestore()
    }
  })

  it('keeps an asynchronous binding failure on the registered task', async () => {
    const put = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('quota exceeded'))
    const KV = auditBinding(put)
    const settled: Promise<string>[] = []
    const waitUntil = (work: Promise<unknown>) => {
      settled.push(
        work.then(
          () => 'ok',
          (error: unknown) => (error instanceof Error ? error.message : 'failed'),
        ),
      )
    }
    const req = new Request('https://app/audit/async', { method: 'POST', body: 'sample' })
    const response = await worker.fetch(req, { KV }, { waitUntil })
    expect(response.status).toBe(202)
    expect(await Promise.all(settled)).toEqual(['quota exceeded'])
    expect(put).toHaveBeenCalledOnce()
  })

  it('performs outbound fetch via JSPI bridge', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://upstream.example.test/ping') {
        return new Response('pong-from-stub', {
          status: 200,
          statusText: 'Pong',
          headers: { 'x-stub': 'ok' },
        })
      }
      return origFetch(input, init)
    }
    try {
      const ctx = createExecutionContext()
      const res = await worker.fetch(
        new Request('http://example.com/proxy?url=https://upstream.example.test/ping'),
        env,
        ctx,
      )
      await waitOnExecutionContext(ctx)
      expect(res.status).toBe(200)
      expect(res.headers.get('x-stub')).toBe('ok')
      expect(res.statusText).toBe('Pong')
      expect(await res.text()).toBe('pong-from-stub')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it.each(['GET', 'HEAD'])(
    'keeps legacy %s requests bodyless for FetcherHost and waitUntil',
    async (method) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })))
      const url = 'https://upstream.example.test/check'
      const proxy = `https://app/proxy?url=${url}&body=ignored`
      try {
        const ctx = createExecutionContext()
        const sync = await worker.fetch(new Request(proxy, { method }), env, ctx)
        expect(sync.status).toBe(204)
        const queued = await worker.fetch(
          new Request(`${proxy}&background=1`, { method }),
          env,
          ctx,
        )
        expect(queued.status).toBe(202)
        await waitOnExecutionContext(ctx)
        expect(fetch).toHaveBeenCalledTimes(2)
        for (const [input] of fetch.mock.calls) {
          expect(input).toBeInstanceOf(Request)
          expect(input).toMatchObject({ url, method, body: null })
        }
      } finally {
        fetch.mockRestore()
      }
    },
  )

  it('rejects invalid proxy URLs in Blood before calling host fetch', async () => {
    const ctx = createExecutionContext()
    const res = await worker.fetch(
      new Request('http://example.com/proxy?url=ftp://bad.example.test'),
      env,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(res.status).toBe(400)
  })

  it('processes queue batches via linear QueueMessage handler (ack + retry)', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'm-ack', timestamp: new Date(1700000000000), attempts: 1, body: 'hello-queue' },
      { id: 'm-retry', timestamp: new Date(1700000000001), attempts: 1, body: 'retry:later' },
    ])
    const retryOpts: Array<{ delaySeconds?: number } | undefined> = []
    const origRetry = batch.messages[1].retry.bind(batch.messages[1])
    batch.messages[1].retry = (opts) => {
      retryOpts.push(opts)
      return origRetry(opts)
    }
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)

    expect(result.ackAll).toBe(false)
    expect(result.retryBatch.retry).toBe(false)
    expect(result.explicitAcks).toContain('m-ack')
    // getQueueResult records only `{ msgId }`, so verify delaySeconds via the wrapped retry call.
    expect(result.retryMessages).toEqual([{ msgId: 'm-retry' }])
    expect(retryOpts).toEqual([{ delaySeconds: 10 }])
    expect(await env.KV.get('q:m-ack')).toBe('hello-queue')
    expect(await env.KV.get('q:m-retry')).toBeNull()
  })

  it('commits each ack before the next handler, even if that delivery fails', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'first', timestamp: new Date(), attempts: 1, body: 'a' },
      { id: 'second', timestamp: new Date(), attempts: 1, body: 'b' },
    ])
    const first = vi.spyOn(batch.messages[0], 'ack')
    const second = vi.spyOn(batch.messages[1], 'ack').mockImplementation(() => {
      throw new Error('failed')
    })
    const written: number[] = []
    const put = vi.spyOn(env.KV, 'put').mockImplementation(() => {
      written.push(first.mock.calls.length)
      return Promise.resolve()
    })
    try {
      await expect(worker.queue(batch, env, createExecutionContext())).rejects.toThrow(
        'could not apply queue disposition',
      )
      expect(written).toEqual([0, 1])
      expect(first).toHaveBeenCalledOnce()
      expect(second).toHaveBeenCalledOnce()
    } finally {
      put.mockRestore()
    }
  })

  it('rejects oversized single and aggregate payloads before submitting to the platform', async () => {
    const single = new Request('https://app/enqueue', { method: 'POST', body: 'a'.repeat(128001) })
    const oversized = await worker.fetch(single, {})
    expect(oversized.status).toBe(400)
    expect(await oversized.text()).toBe('message too large: 128001 bytes (maximum 128000)')
    const request = new Request('https://app/enqueue/batch', {
      method: 'POST',
      body: 'a'.repeat(90000),
    })
    const response = await worker.fetch(request, env)
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('batch too large: 270011 bytes (maximum 256000)')
  })

  it('preserves queue defaults, immediate delivery and a full-day delay through Wasm', async () => {
    const send = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const enqueue = (query: string) =>
      worker.fetch(new Request(`https://app/enqueue${query}`, { method: 'POST', body: 'x' }), {
        JOBS: { send },
      })
    expect((await enqueue('')).status).toBe(202)
    expect((await enqueue('?delay=0')).status).toBe(202)
    expect((await enqueue('?delay=86400')).status).toBe(202)
    expect((await enqueue('?delay=86401')).status).toBe(400)
    expect((await enqueue('?delay=-1')).status).toBe(400)
    expect((await enqueue('?delay=%FF')).status).toBe(400)
    const body = Uint8Array.of(120)
    expect(send.mock.calls).toEqual([
      [body, { contentType: 'bytes' }],
      [body, { contentType: 'bytes', delaySeconds: 0 }],
      [body, { contentType: 'bytes', delaySeconds: 86400 }],
    ])
  })

  it('enqueues messages through the Queue producer binding', async () => {
    const captured: Array<{
      body: Uint8Array
      opts?: { contentType?: string; delaySeconds?: number }
    }> = []
    const sendSpy = vi.spyOn(env.JOBS, 'send').mockImplementation((body, opts) => {
      if (!(body instanceof Uint8Array)) {
        return Promise.reject(new Error('expected Uint8Array queue message body'))
      }
      captured.push({ body, opts })
      return Promise.resolve()
    })
    try {
      const ctx = createExecutionContext()
      const res = await worker.fetch(
        new Request('http://example.com/enqueue', { method: 'POST', body: 'job-42' }),
        env,
        ctx,
      )
      await waitOnExecutionContext(ctx)
      expect(res.status).toBe(202)
      expect(captured).toHaveLength(1)
      expect(new TextDecoder().decode(captured[0].body)).toBe('job-42')
      expect(captured[0].opts?.contentType).toBe('bytes')
    } finally {
      sendSpy.mockRestore()
    }
  })
})

async function forward(bodies: unknown[]) {
  const batch = createMessageBatch(
    'forward',
    bodies.map((body, index) => ({
      id: `v8-${index}`,
      timestamp: new Date(),
      attempts: 1,
      body,
    })),
  )
  const ctx = createExecutionContext()
  await worker.queue(batch, { JOBS: env.NAMES }, ctx)
  return getQueueResult(batch, ctx)
}

function legacyWorker() {
  const legacyExports = WebAssembly.Module.exports(mod).filter(
    ({ name }) => name !== 'wb_handle_queue_v8',
  )
  const list = vi.spyOn(WebAssembly.Module, 'exports').mockReturnValueOnce(legacyExports)
  try {
    return createWorker(mod)
  } finally {
    list.mockRestore()
  }
}

describe('typed queue calls through JSPI', () => {
  it('rejects a truncated WKQ1 envelope even when no dispositions are expected', async () => {
    const legacy = legacyWorker()
    const batch = createMessageBatch('jobs', [])
    const wire = queueWire.encodeQueueBatch(batch)
    const broken = vi.spyOn(queueWire, 'encodeQueueBatch').mockReturnValueOnce(wire.slice(0, -1))
    try {
      await expect(legacy.queue(batch, env, createExecutionContext())).rejects.toThrow(
        'invalid queue batch',
      )
    } finally {
      broken.mockRestore()
    }
    await legacy.queue(batch, env, createExecutionContext())
  })

  it.each([false, true])(
    'rejects invalid final delivery metadata before processing the first message with v8=%s',
    async (v8) => {
      const consumer = v8 ? worker : legacyWorker()
      const batch = createMessageBatch('jobs', [
        { id: 'first', timestamp: new Date(), attempts: 1, body: 'ready' },
        { id: 'last', timestamp: new Date(), attempts: 1, body: '' },
      ])
      const wire = queueWire.encodeQueueBatch(batch, v8)
      new DataView(wire.buffer, wire.byteOffset, wire.byteLength).setUint32(
        wire.length - 8,
        0,
        true,
      )
      const broken = vi.spyOn(queueWire, 'encodeQueueBatch').mockReturnValueOnce(wire)
      const put = vi.spyOn(env.KV, 'put').mockResolvedValue(undefined)
      const ack = vi.spyOn(batch.messages[0], 'ack')
      const retry = vi.spyOn(batch.messages[0], 'retry')
      try {
        await expect(consumer.queue(batch, env, createExecutionContext())).rejects.toThrow(
          v8 ? 'queue handler failed' : 'invalid queue batch',
        )
        expect(put).not.toHaveBeenCalled()
        expect(ack).not.toHaveBeenCalled()
        expect(retry).not.toHaveBeenCalled()
      } finally {
        retry.mockRestore()
        ack.mockRestore()
        put.mockRestore()
        broken.mockRestore()
      }
    },
  )

  it('commits legacy dispositions only after the entire Blood handler succeeds', async () => {
    const legacy = legacyWorker()
    const batch = createMessageBatch('jobs', [
      { id: 'before', timestamp: new Date(), attempts: 1, body: 'persisted' },
      { id: 'retry', timestamp: new Date(), attempts: 1, body: 'retry:later' },
      { id: 'failure', timestamp: new Date(), attempts: 1, body: 'not stored' },
    ])
    const first = vi.spyOn(batch.messages[0], 'ack')
    const retry = vi.spyOn(batch.messages[1], 'retry')
    const last = vi.spyOn(batch.messages[2], 'ack')
    const put = vi
      .spyOn(env.KV, 'put')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('store unavailable'))
    try {
      await expect(legacy.queue(batch, env, createExecutionContext())).rejects.toThrow(
        'queue storage failed',
      )
      expect(put).toHaveBeenCalledTimes(2)
      expect(first).not.toHaveBeenCalled()
      expect(retry).not.toHaveBeenCalled()
      expect(last).not.toHaveBeenCalled()
    } finally {
      put.mockRestore()
    }
    const ctx = createExecutionContext()
    await legacy.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['before', 'failure'])
    expect(result.retryMessages).toEqual([{ msgId: 'retry' }])
  })

  it('rejects a legacy handler returning without any result rather than implicitly acknowledging it', async () => {
    const legacy = legacyWorker()
    const batch = createMessageBatch('jobs', [
      { id: 'missing', timestamp: new Date(), attempts: 1, body: 'lost' },
    ])
    const ack = vi.spyOn(batch.messages[0], 'ack')
    const all = vi.spyOn(batch, 'ackAll')
    const entry = vi.spyOn(WebAssembly, 'promising').mockReturnValueOnce(async () => {})
    try {
      await expect(legacy.queue(batch, env, createExecutionContext())).rejects.toThrow(
        'worker returned no queue dispositions',
      )
      expect(ack).not.toHaveBeenCalled()
      expect(all).not.toHaveBeenCalled()
    } finally {
      entry.mockRestore()
    }
    const ctx = createExecutionContext()
    await legacy.queue(batch, env, ctx)
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(['missing'])
  })

  it('allows an explicitly dispatched empty batch', async () => {
    const batch = createMessageBatch('jobs', [])
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    expect((await getQueueResult(batch, ctx)).outcome).toBe('ok')
  })

  it('leaves implicit deliveries to waitUntil while committing explicit acks', async () => {
    const batch = createMessageBatch('deferred', [
      { id: 'now', timestamp: new Date(), attempts: 1, body: 'immediate' },
      { id: 'later', timestamp: new Date(), attempts: 1, body: 'stored after delivery' },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.outcome).toBe('ok')
    expect(result.explicitAcks).toEqual(['now'])
    expect(result.ackAll).toBe(false)
    expect(result.retryMessages).toEqual([])
    expect(await env.KV.get('q:task')).toBe('stored after delivery')
  })

  it('allows a fully implicit batch to complete without any explicit dispositions', async () => {
    const batch = createMessageBatch('deferred', [
      { id: 'success', timestamp: new Date(), attempts: 1, body: 'complete' },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual([])
    expect(result.ackAll).toBe(false)
    expect(result.retryBatch.retry).toBe(false)
    expect(result.retryMessages).toEqual([])
    expect(await env.KV.get('q:task')).toBe('complete')
  })

  it('accepts a fully implicit batch but propagates failed background work', async () => {
    const batch = createMessageBatch('deferred', [
      { id: 'only', timestamp: new Date(), attempts: 1, body: 'pending' },
    ])
    const ctx = createExecutionContext()
    const ack = vi.spyOn(batch.messages[0], 'ack')
    await worker.queue(batch, {}, ctx)
    await expect(getQueueResult(batch, ctx)).rejects.toThrow('queue task failed')
    expect(ack).not.toHaveBeenCalled()
  })

  it('forwards a cyclic V8 handle in waitUntil through the real producer before implicit ack', async () => {
    const cycle: unknown[] = [77n]
    cycle.push(cycle)
    const batch = createMessageBatch('forward-later', [
      { id: 'later-v8', timestamp: new Date(), attempts: 1, body: { name: 'later', cycle } },
    ])
    const ctx = createExecutionContext()
    const send = vi.spyOn(env.NAMES, 'send')
    try {
      await worker.queue(batch, { JOBS: env.NAMES }, ctx)
      const result = await getQueueResult(batch, ctx)
      expect(send).toHaveBeenCalledOnce()
      expect(send.mock.calls[0][0]).toBe(batch.messages[0].body)
      expect(send.mock.calls[0][1]).toEqual({ contentType: 'v8' })
      expect(result.outcome).toBe('ok')
      expect(result.ackAll).toBe(false)
      expect(result.explicitAcks).toEqual([])
      expect(result.retryMessages).toEqual([])
      expect(result.retryBatch.retry).toBe(false)
      await expect.poll(deliveredJobs, { timeout: 4000 }).toEqual(['later'])
    } finally {
      send.mockRestore()
    }
  })

  it('leaves a failed deferred V8 send unacknowledged for platform retry', async () => {
    const value: Record<string, unknown> = { big: 77n, tooLarge: 'x'.repeat(129 * 1024) }
    value.self = value
    const batch = createMessageBatch('forward-later', [
      { id: 'bad-v8', timestamp: new Date(), attempts: 1, body: value },
    ])
    const ctx = createExecutionContext()
    const ack = vi.spyOn(batch.messages[0], 'ack')
    const ackAll = vi.spyOn(batch, 'ackAll')
    const send = vi.spyOn(env.JOBS, 'send')
    try {
      await worker.queue(batch, env, ctx)
      await expect(getQueueResult(batch, ctx)).rejects.toThrow('queue task failed')
      expect(send.mock.calls[0][0]).toBe(batch.messages[0].body)
      expect(ack).not.toHaveBeenCalled()
      expect(ackAll).not.toHaveBeenCalled()
    } finally {
      send.mockRestore()
    }
  })

  it('delivers all three mixed batch messages to KV across per-message and inherited delays', async () => {
    const req = new Request('https://app/enqueue/batch', { method: 'POST', body: 'real batch' })
    const ctx = createExecutionContext()
    const response = await worker.fetch(req, env, ctx)
    await waitOnExecutionContext(ctx)
    expect(await response.text()).toBe('enqueued batch')
    await expect
      .poll(deliveredJobs, { timeout: 30000, interval: 250 })
      .toEqual(['real batch', 'real batch', '{"task":"real batch"}'])
  }, 35000)

  it('forwards V8 names through a local Queue to the typed consumer', async () => {
    const item = { name: 'from V8', date: new Date(1234) }
    expect((await forward([item])).ackAll).toBe(true)
    expect((await forward([item, { name: 'second' }])).ackAll).toBe(true)
    const rejected = await forward(['x'.repeat(129 * 1024)])
    expect(rejected.retryBatch.retry).toBe(true)
    expect(rejected.ackAll).toBe(false)
    await expect.poll(deliveredJobs, { timeout: 4000 }).toEqual(['from V8', 'from V8', 'second'])
  })

  it('issues one mixed batch with independent and inherited delays', async () => {
    const sendBatch = vi
      .fn<(messages: unknown[], options: unknown) => Promise<void>>()
      .mockResolvedValue(undefined)
    const ctx = createExecutionContext()
    const response = await worker.fetch(
      new Request('http://example.com/enqueue/batch', { method: 'POST', body: 'job-42' }),
      { JOBS: { send: vi.fn<() => void>(), sendBatch } },
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(response.status).toBe(200)
    expect(sendBatch).toHaveBeenCalledExactlyOnceWith(
      [
        { body: 'job-42', contentType: 'text' },
        { body: { task: 'job-42' }, contentType: 'json', delaySeconds: 3 },
        { body: new TextEncoder().encode('job-42'), contentType: 'bytes', delaySeconds: 0 },
      ],
      { delaySeconds: 20 },
    )
  })

  it('consumes JSON and byte array bodies via typed lookups and linear dispositions', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'job-json', timestamp: new Date(), attempts: 2, body: { task: 'email' } },
      {
        id: 'job-bytes',
        timestamp: new Date(),
        attempts: 1,
        body: new TextEncoder().encode('a'.repeat(5000)),
      },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['job-json', 'job-bytes'])
    expect(await env.KV.get('q:job-json')).toBe('{"task":"email"}')
    expect(await env.KV.get('q:job-bytes')).toBe('a'.repeat(5000))
  })

  it('reads a property without serializing cyclic V8 siblings and retries missing or mistyped fields', async () => {
    const value: Record<string, unknown> = { name: 'Ada', count: 42n }
    value.self = value
    const batch = createMessageBatch('names', [
      { id: 'named', timestamp: new Date(), attempts: 1, body: value },
      { id: 'missing', timestamp: new Date(), attempts: 1, body: { count: 1n } },
      { id: 'invalid', timestamp: new Date(), attempts: 1, body: { name: 3 } },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['named'])
    expect(result.retryMessages).toEqual([{ msgId: 'missing' }, { msgId: 'invalid' }])
    expect(await env.KV.get('q:named')).toBe('Ada')
  })

  it('forwards cyclic V8 values by reference then acknowledges the whole batch', async () => {
    const cycle: unknown[] = [42n]
    cycle.push(cycle)
    const batch = createMessageBatch('forward', [
      { id: 'job-cycle', timestamp: new Date(), attempts: 1, body: cycle },
      { id: 'job-v8', timestamp: new Date(), attempts: 1, body: 55n },
    ])
    const sendBatch = vi
      .fn<(messages: Array<{ body: unknown; contentType: string }>) => Promise<void>>()
      .mockResolvedValue(undefined)
    const ctx = createExecutionContext()
    await worker.queue(batch, { JOBS: { send: vi.fn<() => void>(), sendBatch } }, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.ackAll).toBe(true)
    expect(result.explicitAcks).toEqual([])
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(sendBatch.mock.calls[0][0][0].contentType).toBe('v8')
    expect(sendBatch.mock.calls[0][0][0].body).toBe(batch.messages[0].body)
  })

  it('retries the whole batch with a delay if forwarding fails', async () => {
    const batch = createMessageBatch('forward', [
      { id: 'job-fail', timestamp: new Date(), attempts: 1, body: 42n },
    ])
    const retry = vi.spyOn(batch, 'retryAll')
    const ctx = createExecutionContext()
    const send = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('unavailable'))
    await worker.queue(batch, { JOBS: { send, sendBatch: vi.fn<() => void>() } }, ctx)
    expect(send).toHaveBeenCalledExactlyOnceWith(42n, { contentType: 'v8' })
    const result = await getQueueResult(batch, ctx)
    expect(retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 15 })
    expect(result.retryBatch.retry).toBe(true)
    expect(result.retryMessages).toEqual([])
  })
})

async function openJobSocket(name: string, query: string) {
  const response = await exports.default.fetch(
    'https://app/job/ws?name=' + encodeURIComponent(name) + '&' + query,
    {
      headers: { upgrade: 'websocket', 'sec-websocket-protocol': 'jobs.v1, echo' },
    },
  )
  const socket = response.webSocket
  if (!socket) throw new Error(`No WebSocket (${response.status}): ${await response.text()}`)
  socket.binaryType = 'arraybuffer'
  socket.accept()
  return { socket, protocol: response.headers.get('sec-websocket-protocol') }
}

async function exchange(
  socket: WebSocket,
  data: string | Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const reply = Promise.withResolvers<unknown>()
  const message = (event: MessageEvent<unknown>) => reply.resolve(event.data)
  const closed = (event: CloseEvent) =>
    reply.reject(new Error(`Closed: ${event.code} ${event.reason}`))
  socket.addEventListener('message', message)
  socket.addEventListener('close', closed)
  try {
    socket.send(data)
    const raw = await reply.promise
    if (raw === 'pong') return raw
    return typeof raw === 'string' ? JSON.parse(raw) : raw
  } finally {
    socket.removeEventListener('message', message)
    socket.removeEventListener('close', closed)
  }
}

async function closeJobSocket(socket: WebSocket) {
  if (socket.readyState !== WebSocket.OPEN) return
  const closed = Promise.withResolvers<void>()
  socket.addEventListener('close', () => closed.resolve(), { once: true })
  socket.close(1000, 'done')
  await closed.promise
}

function collectUntilPong(socket: WebSocket) {
  const frames: unknown[] = []
  const finished = Promise.withResolvers<unknown[]>()
  const collect = ({ data }: MessageEvent<unknown>) => {
    if (data === 'pong') {
      socket.removeEventListener('message', collect)
      finished.resolve(frames)
    } else frames.push(data)
  }
  socket.addEventListener('message', collect)
  return () => {
    socket.send('ping')
    return finished.promise
  }
}

describe('hibernating JobObject WebSockets', () => {
  it('broadcasts text by exact tag and binary to all peers of one evicted object', async () => {
    const name = 'broadcast'
    const [{ socket: news }, { socket: blank }, { socket: all }, { socket: other }] =
      await Promise.all([
        openJobSocket(name, 'tag=news&tag=%E8%8C%B6'),
        openJobSocket(name, 'tag='),
        openJobSocket(name, ''),
        openJobSocket('another-group', 'tag=news'),
      ])
    const sockets = [news, blank, all, other]
    try {
      const results = sockets.map(collectUntilPong)
      await evictDurableObject(exports.JobObject.getByName(name))
      const post = async (tag: string, body: string | Uint8Array<ArrayBuffer>, sent: number) => {
        const response = await exports.default.fetch(
          `https://app/job/broadcast?name=${name}${tag}`,
          {
            method: 'POST',
            headers: {
              'content-type':
                typeof body === 'string' ? 'Text/Plain; charset=UTF-8' : 'application/octet-stream',
            },
            body,
          },
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sent, skipped: 0, failed: 0 })
      }
      const bytes = new Uint8Array(8192).fill(255)
      await post('&tag=news', '\uFEFFnews', 1)
      await post('&tag=%E8%8C%B6', 'お茶', 1)
      await post('&tag=News', 'nobody', 0)
      await post('&tag=', 'blank', 1)
      await post('', bytes, 3)
      expect(await Promise.all(results.map((finish) => finish()))).toStrictEqual([
        ['\uFEFFnews', 'お茶', bytes.buffer],
        ['blank', bytes.buffer],
        [bytes.buffer],
        [],
      ])
      expect(await exchange(news, 'echo')).toMatchObject({ sequence: 1, text: 'echo' })
    } finally {
      await Promise.all(sockets.map(closeJobSocket))
    }
  })

  it('enforces separate byte limits when replacing the object-wide heartbeat', async () => {
    await runInDurableObject(
      exports.JobObject.getByName('heart-limit'),
      async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const set = (request: string, response: string) =>
          runDurableCall(
            'durable.autoResponse.set',
            { request, response },
            new Uint8Array(),
            invocation,
          )
        const full = 'é'.repeat(1024)
        await set(full, full)
        await expect(set(full + 'x', 'short')).rejects.toThrow(/2048/)
        await expect(set('short', full + 'x')).rejects.toThrow(/2048/)
        expect(state.getWebSocketAutoResponse()?.request).toBe(full)
        expect(state.getWebSocketAutoResponse()?.response).toBe(full)
      },
    )
  })

  it('answers ping while hibernating and records a timestamp on the matching socket only', async () => {
    const name = 'heartbeat'
    const stub = exports.JobObject.getByName(name)
    const a = await openJobSocket(name, 'tag=first')
    const b = await openJobSocket(name, 'tag=second')
    try {
      await evictDurableObject(stub)
      expect(await exchange(a.socket, 'ping')).toBe('pong')
      expect(await exchange(a.socket, 'ping')).toBe('pong')
      const first = await exchange(a.socket, 'next')
      expect(first).toMatchObject({ sequence: 1, text: 'next' })
      const second = await exchange(b.socket, 'next')
      expect(second).not.toHaveProperty('last_ping_ms')
      const timestamp = await runInDurableObject(stub, async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const read = () =>
          runDurableCall('durable.autoResponse.get', {}, new Uint8Array(), invocation)
        expect(await read()).toEqual(json({ request: 'ping', response: 'pong' }))
        await runDurableCall('durable.autoResponse.clear', {}, new Uint8Array(), invocation)
        expect(await read()).toEqual(json(null))
        return state.getWebSocketAutoResponseTimestamp(state.getWebSockets('first')[0])?.getTime()
      })
      expect(timestamp).toBeGreaterThan(0)
      expect(first).toHaveProperty('last_ping_ms', timestamp)
      expect(await exchange(a.socket, 'ping')).toMatchObject({
        text: 'ping',
        sequence: 2,
        last_ping_ms: timestamp,
      })
    } finally {
      await Promise.all([closeJobSocket(a.socket), closeJobSocket(b.socket)])
    }
  })

  it('keeps the last valid attachment if an oversized replacement fails', async () => {
    const name = 'attachment'
    const { socket } = await openJobSocket(name, '')
    const stub = exports.JobObject.getByName(name)
    try {
      await runInDurableObject(stub, (_instance, state) => {
        const current = new WebSocketConnection(state.getWebSockets()[0], state)
        const encoder = new TextEncoder()
        const maxJsonBytes = 16_384 - 11
        const valid = encoder.encode(' '.repeat(maxJsonBytes - 1) + '8')
        const oversized = encoder.encode(' '.repeat(maxJsonBytes) + '9')
        current.run('websocket.setState', {}, valid)
        expect(() => current.run('websocket.setState', {}, oversized)).toThrow(/16384/)
        expect(current.run('websocket.state', {}, new Uint8Array())).toEqual(valid)
      })
      await evictDurableObject(stub)
      expect(await exchange(socket, 'after')).toMatchObject({ sequence: 9, text: 'after' })
    } finally {
      await closeJobSocket(socket)
    }
  })

  it('opens outbound WebSockets from Blood to an actual hibernating object', async () => {
    const name = 'client'
    const url = 'https://app/job/exchange?name=' + name
    const post = (body: string | Uint8Array<ArrayBuffer>) =>
      exports.default.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': typeof body === 'string' ? 'text/plain' : 'application/octet-stream',
        },
        body,
      })
    const text = '\ufeff雪\0'.repeat(1400)
    const reply = await post(text)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({
      text,
      tags: [],
      sequence: 1,
      object_id: exports.JobObject.idFromName(name).toString(),
    })
    const binary = Uint8Array.from({ length: 8193 }, (_, i) => i * 41)
    expect(await (await post(binary)).arrayBuffer()).toStrictEqual(binary.buffer)
    expect(await (await post(new Uint8Array())).arrayBuffer()).toStrictEqual(new ArrayBuffer(0))
    expect(await (await post('ping')).text()).toBe('pong')
    expect(await (await post('bye')).json()).toMatchObject({ code: 4000, reason: 'done' })
  })

  it('isolates simultaneous outbound connections and validates exchange input', async () => {
    const base = 'https://app/job/exchange?name=multiple'
    const requests = Array.from({ length: 8 }, (_, i) => 'msg-' + i)
    const replies = await Promise.all(
      requests.map(async (body) => {
        const result = await exports.default.fetch(base, { method: 'POST', body })
        const reply: unknown = await result.json()
        return reply
      }),
    )
    const id = exports.JobObject.idFromName('multiple').toString()
    expect(replies).toEqual(
      requests.map((text) => ({ text, tags: [], sequence: 1, object_id: id })),
    )
    const bad = await Promise.all([
      exports.default.fetch(base),
      exports.default.fetch(base + '&name=x', { method: 'POST', body: 'input' }),
      exports.default.fetch(base, {
        method: 'POST',
        body: 'input',
        headers: { 'content-type': 'application/json' },
      }),
      exports.default.fetch(base, {
        method: 'POST',
        body: Uint8Array.of(255),
        headers: { 'content-type': 'text/plain' },
      }),
    ])
    expect(bad.map(({ status }) => status)).toEqual([405, 400, 415, 400])
  })

  it('requires exactly one job name and a WebSocket upgrade on the public route', async () => {
    const url = 'https://app/job/ws?'
    const headers = { upgrade: 'websocket' }
    const responses = await Promise.all([
      exports.default.fetch(url + 'name=a'),
      exports.default.fetch(url, { headers }),
      exports.default.fetch(url + 'name=a&name=b', { headers }),
      exports.default.fetch(url + 'name=%ZZ', { headers }),
      exports.default.fetch(url + 'name=a&protocol=other', { headers }),
      exports.default.fetch(url + 'name=a&protocol=jobs.v1&proto%63ol=echo', {
        headers: { ...headers, 'sec-websocket-protocol': 'jobs.v1, echo' },
      }),
    ])
    expect(responses.map((r) => r.status)).toEqual([400, 400, 400, 400, 400, 400])
    expect(await responses[4].text()).toBe('invalid WebSocket upgrade')
    expect(await responses[5].text()).toBe('invalid protocol')
  })

  it('restores per-connection counters and tags after an actual object eviction', async () => {
    const name = 'room'
    const id = exports.JobObject.idFromName(name).toString()
    const stub = exports.JobObject.getByName(name)
    const a = await openJobSocket(name, 'protocol=jobs%2Ev1&tag=%E8%8C%B6&tag=%E8%8C%B6')
    const b = await openJobSocket(name, '')
    try {
      expect(a.protocol).toBe('jobs.v1')
      expect(b.protocol).toBeNull()
      const left = { object_id: id, tags: ['茶'] }
      const right = { object_id: id, tags: [] }
      expect(await exchange(a.socket, 'first')).toEqual({ ...left, sequence: 1, text: 'first' })
      expect(await exchange(b.socket, 'other')).toEqual({ ...right, sequence: 1, text: 'other' })
      expect(await exchange(a.socket, '次')).toEqual({ ...left, sequence: 2, text: '次' })
      await evictDurableObject(stub)
      expect(await exchange(b.socket, '')).toEqual({ ...right, sequence: 2, text: '' })
      const binary = new Uint8Array(8192).fill(255)
      expect(await exchange(a.socket, binary)).toStrictEqual(binary.buffer)
      expect(await exchange(a.socket, '\uFEFFok')).toEqual({
        ...left,
        sequence: 3,
        text: '\uFEFFok',
      })
      const closed = Promise.withResolvers<CloseEvent>()
      a.socket.addEventListener('close', (event) => closed.resolve(event), { once: true })
      a.socket.send('bye')
      await expect(closed.promise).resolves.toMatchObject({ code: 4000, reason: 'done' })
    } finally {
      await Promise.all([closeJobSocket(a.socket), closeJobSocket(b.socket)])
    }
  })

  it('preserves the order of consecutive messages through the Worker and object', async () => {
    const { socket } = await openJobSocket('burst', 'tag=news')
    const id = exports.JobObject.idFromName('burst').toString()
    const closed = Promise.withResolvers<CloseEvent>()
    const received: unknown[] = []
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (typeof event.data === 'string') received.push(JSON.parse(event.data))
    })
    socket.addEventListener('close', (event) => closed.resolve(event), { once: true })
    const messages = Array.from({ length: 32 }, (_, i) => String(i))
    try {
      for (const text of messages) socket.send(text)
      socket.send('bye')
      await expect(closed.promise).resolves.toMatchObject({ code: 4000, reason: 'done' })
      expect(received).toEqual(
        messages.map((text, i) => ({ text, tags: ['news'], object_id: id, sequence: i + 1 })),
      )
    } finally {
      await closeJobSocket(socket)
    }
  })

  it('accepts ten distinct tags and 256 UTF-8 bytes per tag', async () => {
    const tags = Array.from({ length: 9 }, (_, i) => 'room-' + String(i))
    tags.push('é'.repeat(128))
    const { socket } = await openJobSocket(
      'limits',
      [...tags, tags[0]].map((tag) => 'tag=' + encodeURIComponent(tag)).join('&'),
    )
    try {
      const reply = await exchange(socket, 'limits')
      expect(reply).toHaveProperty('tags.length', 10)
      expect(reply).toHaveProperty('tags', expect.arrayContaining(tags))
    } finally {
      await closeJobSocket(socket)
    }
  })

  it.each([
    'tag=%zz',
    'protocol=unsupported',
    'tag=' + 'é'.repeat(128) + '!',
    Array.from({ length: 11 }, (_, i) => 'tag=' + String(i)).join('&'),
  ])('rejects an invalid upgrade %s', async (query) => {
    const response = await exports.JobObject.getByName('invalid').fetch(
      'https://job/job/ws?' + query,
      { headers: { upgrade: 'websocket' } },
    )
    expect(response.status).toBe(400)
    expect(response.webSocket).toBeFalsy()
  })
})

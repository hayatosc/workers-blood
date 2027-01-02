import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  reset,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as queueWire from '../../js/queue.ts'
import { createWorker } from '../../js/worker.ts'
import queueModule from './legacy-queue.wasm'
import worker from './worker.ts'

afterEach(reset)

const auditRequest = () =>
  new Request('https://app/audit/rejected', { method: 'POST', body: 'ignore' })

const kvBinding = (put: () => Promise<void>) => ({
  put,
  get: vi.fn<() => Promise<null>>(),
  delete: vi.fn<() => Promise<void>>(),
  list: vi.fn<() => Promise<unknown>>(),
})

describe('outbound fetch', () => {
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
    'forwards %s requests through FetcherHost and waitUntil',
    async (method) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })))
      const url = 'https://upstream.example.test/check'
      const proxy = `https://app/proxy?url=${url}`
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
})

describe('background KV writes', () => {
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
    const KV = kvBinding(put)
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

  it('keeps an asynchronous binding failure on the registered task', async () => {
    const put = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('quota exceeded'))
    const KV = kvBinding(put)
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
})

function expectQueueMetrics(metrics: unknown) {
  expect(metrics).toHaveProperty('backlog_count', expect.any(Number))
  expect(metrics).toHaveProperty('backlog_bytes', expect.any(Number))
  expect(metrics).toHaveProperty('oldest_message_timestamp_ms')
}

const enqueueDirect = (body: BodyInit, bindings: Parameters<typeof worker.fetch>[1], suffix = '') =>
  worker.fetch(
    new Request('https://app/enqueue/direct' + suffix, { method: 'POST', body }),
    bindings,
  )

async function deliveredJobs() {
  const { keys } = await env.KV.list({ prefix: 'q:' })
  const values = await Promise.all(keys.map(({ name }) => env.KV.get(name)))
  return values.toSorted((a, b) => (a === b ? 0 : String(a) < String(b) ? -1 : 1))
}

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

function createLegacyWorker() {
  const legacyExports = WebAssembly.Module.exports(queueModule).filter(
    ({ name }) => name !== 'wb_handle_queue_v8',
  )
  const list = vi.spyOn(WebAssembly.Module, 'exports').mockReturnValueOnce(legacyExports)
  try {
    return createWorker(queueModule)
  } finally {
    list.mockRestore()
  }
}

describe('typed queue calls through JSPI', () => {
  const legacy = createLegacyWorker()

  it.each([
    { mode: 'inline', handler: legacy },
    { mode: 'deferred', handler: worker },
  ])('indexes R2 notifications from $mode queue bodies', async ({ handler }) => {
    const timestamp = new Date(1000)
    const meta = { timestamp, attempts: 1 }
    const event = { account: 'example', bucket: 'files', eventTime: timestamp.toISOString() }
    await env.KV.put('files/old', 'v1')
    const batch = createMessageBatch('objects', [
      {
        ...meta,
        id: 'copy',
        body: {
          ...event,
          action: 'CopyObject',
          object: { key: 'a%2Fb+茶', size: 23, eTag: 'v2' },
          copySource: { bucket: 'files', object: 'old' },
        },
      },
      {
        ...meta,
        id: 'invalid',
        body: { ...event, action: 'PutObject', object: { key: 'missing' } },
      },
      {
        ...meta,
        id: 'expired',
        body: { ...event, action: 'LifecycleDeletion', object: { key: 'old' } },
      },
    ])
    const ctx = createExecutionContext()
    await handler.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['copy', 'expired'])
    expect(result.retryMessages).toEqual([{ msgId: 'invalid' }])
    expect(await env.KV.get('files/a%2Fb+茶')).toBe('v2')
    expect(await env.KV.get('files/old')).toBeNull()
  })

  it('processes JSON objects and byte payloads while retrying a malformed order independently', async () => {
    const batch = createMessageBatch('orders', [
      { id: 'a', timestamp: new Date(1001), attempts: 1, body: { number: 12 } },
      { id: 'b', timestamp: new Date(2002), attempts: 4, body: { number: 'wrong' } },
      {
        id: 'c',
        timestamp: new Date(3003),
        attempts: 2,
        body: new TextEncoder().encode('{"number":18446744073709551615}').buffer,
      },
    ])
    const ctx = createExecutionContext()
    await legacy.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['a', 'c'])
    expect(result.retryMessages).toEqual([{ msgId: 'b' }])
    expect(await env.KV.get('order:a')).toBe('12/1001/1')
    expect(await env.KV.get('order:b')).toBeNull()
    expect(await env.KV.get('order:c')).toBe('18446744073709551615/3003/2')
  })

  it('processes queue batches via linear QueueMessage handler (ack + retry)', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'm-ack', timestamp: new Date(1700000000000), attempts: 1, body: 'hello-queue' },
      { id: 'm-retry', timestamp: new Date(1700000000001), attempts: 1, body: 'retry:later' },
      { id: 'm-default', timestamp: new Date(1700000000002), attempts: 1, body: 'retry' },
    ])
    const timed = vi.spyOn(batch.messages[1], 'retry')
    const inherited = vi.spyOn(batch.messages[2], 'retry')
    const ctx = createExecutionContext()
    await worker.queue(batch, env, ctx)
    const result = await getQueueResult(batch, ctx)

    expect(result.ackAll).toBe(false)
    expect(result.retryBatch.retry).toBe(false)
    expect(result.explicitAcks).toContain('m-ack')
    expect(result.retryMessages).toEqual([{ msgId: 'm-retry' }, { msgId: 'm-default' }])
    expect(timed).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 10 })
    expect(inherited).toHaveBeenCalledExactlyOnceWith()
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

  it('rejects oversized aggregate payloads before sending', async () => {
    const request = new Request('https://app/enqueue/batch', {
      method: 'POST',
      body: 'a'.repeat(90000),
    })
    const response = await worker.fetch(request, env)
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('batch too large: 270011 bytes (maximum 256000)')
  })

  it('rejects a truncated WKQ1 envelope even when no dispositions are expected', async () => {
    const batch = createMessageBatch('jobs', [])
    const { bytes, delivery } = queueWire.prepareQueueBatch(batch, false)
    const broken = vi
      .spyOn(queueWire, 'prepareQueueBatch')
      .mockReturnValueOnce({ bytes: bytes.slice(0, -1), delivery })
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
      const consumer = v8 ? worker : legacy
      const batch = createMessageBatch('jobs', [
        { id: 'first', timestamp: new Date(), attempts: 1, body: 'ready' },
        { id: 'last', timestamp: new Date(), attempts: 1, body: '' },
      ])
      const { bytes: wire, delivery } = queueWire.prepareQueueBatch(batch, v8)
      new DataView(wire.buffer, wire.byteOffset, wire.byteLength).setUint32(
        wire.length - 8,
        0,
        true,
      )
      const broken = vi
        .spyOn(queueWire, 'prepareQueueBatch')
        .mockReturnValueOnce({ bytes: wire, delivery })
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

  it.each(['/enqueue', '/enqueue/batch'])(
    'validates only the receipt after a successful %s',
    async (path) => {
      const send = vi.fn<() => Promise<unknown>>()
      const metrics = vi.fn<() => Promise<never>>()
      const bindings = { JOBS: { send, sendBatch: send, metrics } }
      const submit = async (backlogCount: number, oldestMessageTimestamp: Date | number) => {
        send.mockResolvedValueOnce({
          metadata: { metrics: { backlogCount, backlogBytes: 0, oldestMessageTimestamp } },
        })
        const req = new Request('https://app' + path, { method: 'POST', body: 'tea' })
        const response = await worker.fetch(req, bindings)
        expect(response.status).toBe(200)
        const receipt: unknown = await response.json()
        return receipt
      }
      expect(await submit(0, new Date(0))).toEqual({
        backlog_count: 0,
        backlog_bytes: 0,
        oldest_message_timestamp_ms: null,
      })
      expect(await submit(1, 0)).toEqual({
        backlog_count: 1,
        backlog_bytes: 0,
        oldest_message_timestamp_ms: 0,
      })
      expect(await submit(-1, 0)).toBeNull()
      expect(await submit(2 ** 53, 0)).toBeNull()
      expect(await submit(1, new Date(NaN))).toBeNull()
      expect(send).toHaveBeenCalledTimes(5)
      expect(metrics).not.toHaveBeenCalled()
    },
  )

  it('sends borrowed UTF-8 and byte windows without changing delay semantics', async () => {
    const send = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const bindings = { JOBS: { send, sendBatch: vi.fn<() => Promise<void>>() } }
    const frame = new Uint8Array([99, 0, 255, 7, 98])
    expect((await enqueueDirect(frame, bindings)).status).toBe(204)
    expect(send).toHaveBeenCalledExactlyOnceWith(new Uint8Array([0, 255, 7]), {
      contentType: 'bytes',
      delaySeconds: 0,
    })
    expect((await enqueueDirect('緑茶', bindings, '?text=1')).status).toBe(204)
    expect(send).toHaveBeenLastCalledWith('緑茶', { contentType: 'text' })
    expect(bindings.JOBS.sendBatch).not.toHaveBeenCalled()
    expect((await enqueueDirect('緑茶', env, '?text=1')).status).toBe(204)
    expect((await enqueueDirect('[chai]', env)).status).toBe(204)
    await expect.poll(deliveredJobs, { timeout: 4000 }).toEqual(['chai', '緑茶'])
  })

  it('returns the single-send metrics and delivers a single job to KV', async () => {
    const req = new Request('https://app/enqueue', { method: 'POST', body: 'single job' })
    const response = await worker.fetch(req, env)
    expect(response.status).toBe(200)
    expectQueueMetrics(await response.json())
    await expect.poll(deliveredJobs, { timeout: 4000 }).toEqual(['single job'])
  })

  it('delivers all three mixed batch messages to KV across per-message and inherited delays', async () => {
    const req = new Request('https://app/enqueue/batch', { method: 'POST', body: 'real batch' })
    const ctx = createExecutionContext()
    const response = await worker.fetch(req, env, ctx)
    await waitOnExecutionContext(ctx)
    expectQueueMetrics(await response.json())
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

  it('submits a portable binary batch once without individual sends', async () => {
    const sendBatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const submit = (items: number[][]) =>
      worker.fetch(
        new Request('https://app/enqueue/bytes', { method: 'POST', body: JSON.stringify(items) }),
        { JOBS: { sendBatch } },
      )
    expect((await submit([])).status).toBe(400)
    expect(sendBatch).not.toHaveBeenCalled()
    expect((await submit([[0, 255], [128], [1, 2, 3]])).status).toBe(204)
    expect(sendBatch).toHaveBeenCalledExactlyOnceWith(
      [
        { body: Uint8Array.of(0, 255), contentType: 'bytes' },
        { body: Uint8Array.of(128), contentType: 'bytes' },
        { body: Uint8Array.of(1, 2, 3), contentType: 'bytes' },
      ],
      { delaySeconds: 7 },
    )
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
    expect(await response.json()).toBeNull()
    expect(sendBatch).toHaveBeenCalledExactlyOnceWith(
      [
        { body: 'job-42', contentType: 'text' },
        { body: { task: 'job-42' }, contentType: 'json', delaySeconds: 3 },
        { body: new TextEncoder().encode('job-42'), contentType: 'bytes', delaySeconds: 0 },
      ],
      { delaySeconds: 20 },
    )
  })

  it('fetches each deferred payload once and retries only the unsupported delivery', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'job-json', timestamp: new Date(), attempts: 2, body: { task: 'email' } },
      { id: 'job-v8', timestamp: new Date(), attempts: 1, body: { count: 10n } },
      { id: 'job-text', timestamp: new Date(), attempts: 1, body: '準備中' },
      {
        id: 'job-bytes',
        timestamp: new Date(),
        attempts: 1,
        body: new TextEncoder().encode('a'.repeat(5000)),
      },
    ])
    const ctx = createExecutionContext()
    const calls = vi.spyOn(queueWire, 'runQueueCall')
    try {
      await worker.queue(batch, env, ctx)
      expect(calls.mock.calls.map(([op]) => op)).toEqual(
        batch.messages.flatMap(() => ['queue.body', 'queue.dispose']),
      )
    } finally {
      calls.mockRestore()
    }
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['job-json', 'job-text', 'job-bytes'])
    expect(result.retryMessages).toEqual([{ msgId: 'job-v8' }])
    expect(await env.KV.get('q:job-json')).toBe('{"task":"email"}')
    expect(await env.KV.get('q:job-text')).toBe('準備中')
    expect(await env.KV.get('q:job-v8')).toBeNull()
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

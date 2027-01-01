import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  reset,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../../examples/queue-fetch/worker.ts'

afterEach(reset)

async function deliveredJobs() {
  const { keys } = await env.KV.list({ prefix: 'q:' })
  const values = await Promise.all(keys.map(({ name }) => env.KV.get(name)))
  return values.toSorted((a, b) => (a === b ? 0 : String(a) < String(b) ? -1 : 1))
}

const auditRequest = () =>
  new Request('https://app/audit/rejected', { method: 'POST', body: 'ignore' })

const kvBinding = (put: (key: string, value: Uint8Array) => Promise<void>) => ({
  put,
  get: vi.fn<() => Promise<null>>(),
  delete: vi.fn<() => Promise<void>>(),
  list: vi.fn<() => Promise<unknown>>(),
})

describe('queue-fetch', () => {
  it('acknowledges only successful KV writes and treats every payload as data', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'stored', timestamp: new Date(), attempts: 1, body: 'retry:still a message' },
      { id: 'failed', timestamp: new Date(), attempts: 1, body: 'store me later' },
    ])
    const ctx = createExecutionContext()
    const KV = kvBinding(async (key, value) => {
      if (key === 'q:failed') throw new Error('KV unavailable')
      await env.KV.put(key, new TextDecoder().decode(value))
    })
    const retry = vi.spyOn(batch.messages[1], 'retry')
    await worker.queue(batch, { KV }, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.explicitAcks).toEqual(['stored'])
    expect(result.retryMessages).toEqual([{ msgId: 'failed' }])
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 10 })
    expect(await env.KV.get('q:stored')).toBe('retry:still a message')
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

  it('rejects oversized payloads before submitting to the platform', async () => {
    const single = new Request('https://app/enqueue', { method: 'POST', body: 'a'.repeat(128001) })
    const oversized = await worker.fetch(single, {})
    expect(oversized.status).toBe(400)
    expect(await oversized.text()).toBe('message too large: 128001 bytes (maximum 128000)')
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

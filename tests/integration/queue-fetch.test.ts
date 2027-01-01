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

describe('queue-fetch', () => {
  it('acknowledges only successful KV writes and treats every payload as data', async () => {
    const message = { id: 'job', timestamp: new Date(), attempts: 1, body: 'retry:still a message' }
    const failed = createMessageBatch('jobs', [message])
    const retry = vi.spyOn(failed.messages[0], 'retry')
    const first = createExecutionContext()
    await worker.queue(failed, {}, first)
    const result = await getQueueResult(failed, first)
    expect(result.explicitAcks).toEqual([])
    expect(result.retryMessages).toEqual([{ msgId: 'job' }])
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 10 })

    const delivered = createMessageBatch('jobs', [{ ...message, attempts: 2 }])
    const second = createExecutionContext()
    await worker.queue(delivered, env, second)
    expect((await getQueueResult(delivered, second)).explicitAcks).toEqual(['job'])
    expect(await env.KV.get('q:job')).toBe(message.body)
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

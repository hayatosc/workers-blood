import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import worker from './worker.mjs'

describe('queue-fetch Worker on real workerd (Vitest)', () => {
  it('writes to KV asynchronously via ExecutionContext.waitUntil', async () => {
    const ctx = createExecutionContext()
    const res = await worker.fetch(
      new Request('http://example.com/audit/bg-key-1', {
        method: 'POST',
        body: 'audit-value',
      }),
      env,
      ctx
    )
    expect(res.status).toBe(202)
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('bg-key-1')).toBe('audit-value')
  })

  it('performs outbound fetch via JSPI bridge', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url === 'https://upstream.example.test/ping') {
        return new Response('pong-from-stub', {
          status: 200,
          headers: { 'x-stub': 'ok' },
        })
      }
      return origFetch(input)
    }
    try {
      const ctx = createExecutionContext()
      const res = await worker.fetch(
        new Request('http://example.com/proxy?url=https://upstream.example.test/ping'),
        env,
        ctx
      )
      await waitOnExecutionContext(ctx)
      expect(res.status).toBe(200)
      expect(res.headers.get('x-stub')).toBe('ok')
      expect(await res.text()).toBe('pong-from-stub')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('rejects invalid proxy URLs in Blood before calling host fetch', async () => {
    const ctx = createExecutionContext()
    const res = await worker.fetch(
      new Request('http://example.com/proxy?url=ftp://bad.example.test'),
      env,
      ctx
    )
    await waitOnExecutionContext(ctx)
    expect(res.status).toBe(400)
  })

  it('processes queue batches via linear QueueMessage handler (ack + retry)', async () => {
    const batch = createMessageBatch('jobs', [
      { id: 'm-ack', timestamp: new Date(1700000000000), attempts: 1, body: 'hello-queue' },
      { id: 'm-retry', timestamp: new Date(1700000000001), attempts: 1, body: 'retry:later' },
    ])
    const retryOpts = []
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

  it('enqueues messages through the Queue producer binding', async () => {
    const origSend = env.JOBS.send
    const captured = []
    env.JOBS.send = async (body, opts) => {
      captured.push({ body, opts })
    }
    try {
      const ctx = createExecutionContext()
      const res = await worker.fetch(
        new Request('http://example.com/enqueue', { method: 'POST', body: 'job-42' }),
        env,
        ctx
      )
      await waitOnExecutionContext(ctx)
      expect(res.status).toBe(202)
      expect(captured).toHaveLength(1)
      expect(new TextDecoder().decode(captured[0].body)).toBe('job-42')
      expect(captured[0].opts.contentType).toBe('bytes')
    } finally {
      env.JOBS.send = origSend
    }
  })
})

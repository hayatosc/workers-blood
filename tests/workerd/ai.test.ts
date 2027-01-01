import { describe, expect, it, vi } from 'vitest'
import worker from './worker.ts'

describe('Workers AI with a local binding on workerd', () => {
  const prompt = 'こんにちは "Blood"'
  const request = (path = '/ai') =>
    new Request(`https://example.com${path}`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })

  it('round-trips a typed result larger than the host buffer without repeating inference', async () => {
    const response = '答え'.repeat(1500)
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({ response })
    const result = await worker.fetch(request(), { TEST_AI: { run } })
    expect(result.status).toBe(200)
    expect(await result.text()).toBe(response)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      { prompt },
      { gateway: { id: 'test', skipCache: false, cacheTtl: 60 } },
    )
  })

  it('forwards SSE and binary responses via invocation streams', async () => {
    const sse = 'data: one\n\ndata: [DONE]\n\n'
    const bytes = Uint8Array.of(255, 0, 128)
    const run = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(new Response(sse).body)
      .mockResolvedValueOnce(bytes)
    const bindings = { TEST_AI: { run } }
    const text = await worker.fetch(request('/ai/stream'), bindings)
    expect(text.headers.get('content-type')).toBe('text/event-stream')
    expect(await text.text()).toBe(sse)
    expect(run).toHaveBeenCalledWith('test/text', { prompt, stream: true })
    const binary = await worker.fetch(request('/ai/binary'), bindings)
    expect(binary.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await binary.arrayBuffer())).toEqual(bytes)
    expect(run).toHaveBeenCalledWith('test/image', { prompt })
  })

  it('forwards a raw 429, a bodyless 204 and a large binary response without repeating inference', async () => {
    const data = Uint8Array.from({ length: 1024 * 1024 + 3 }, (_, i) => i * 37 + 13)
    const run = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response('slow down', {
          status: 429,
          statusText: 'Limit',
          headers: { 'retry-after': '45', 'cf-aig-log-id': 'job' },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(data))
    const invoke = () => worker.fetch(request('/ai/raw'), { TEST_AI: { run } })
    const limited = await invoke()
    expect(limited.status).toBe(429)
    expect(limited.statusText).toBe('Limit')
    expect(limited.headers.get('retry-after')).toBe('45')
    expect(limited.headers.get('cf-aig-log-id')).toBe('job')
    expect(await limited.text()).toBe('slow down')
    const empty = await invoke()
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
    expect(await (await invoke()).arrayBuffer()).toStrictEqual(data.buffer)
    expect(run).toHaveBeenCalledTimes(3)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      { prompt },
      {
        returnRawResponse: true,
        gateway: { id: 'test', skipCache: false, cacheTtl: 60 },
      },
    )
  })

  it('keeps raw log IDs and bodies paired across overlapping requests to one binding', async () => {
    const prompts = ['a', 'b', 'c', 'd', 'e', 'f']
    const allStarted = Promise.withResolvers<void>()
    let started = 0
    const ai = {
      aiGatewayLogId: 'shared',
      async run(_model: string, input: { prompt: string }) {
        if (++started === prompts.length) allStarted.resolve()
        await allStarted.promise
        return new Response(input.prompt, { headers: { 'cf-aig-log-id': 'id-' + input.prompt } })
      },
    }
    await Promise.all(
      prompts.map(async (text) => {
        const req = new Request('https://example.com/ai/raw', {
          method: 'POST',
          body: JSON.stringify({ prompt: text }),
        })
        const response = await worker.fetch(req, { TEST_AI: ai })
        expect(response.headers.get('cf-aig-log-id')).toBe('id-' + text)
        expect(await response.text()).toBe(text)
      }),
    )
  })

  it('distinguishes missing bindings, failed inference, and malformed typed output', async () => {
    const missing = await worker.fetch(request(), {})
    expect(missing.status).toBe(500)
    expect(await missing.text()).toContain('MissingBinding')
    const failed = await worker.fetch(request(), {
      TEST_AI: { run: vi.fn<() => Promise<never>>().mockRejectedValue(new Error('unavailable')) },
    })
    expect(failed.status).toBe(500)
    expect(await failed.text()).toContain('Failed')
    const invalid = await worker.fetch(request(), { TEST_AI: { run: () => ({ response: 42 }) } })
    expect(invalid.status).toBe(500)
    expect(await invalid.text()).toContain('BadWire')
  })
})

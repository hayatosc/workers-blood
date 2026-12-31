import { describe, expect, it, vi } from 'vitest'
import { runAiCall } from './ai.ts'
import { Invocation, MissingBinding, json } from './invocation.ts'

function mockAi() {
  const run = vi.fn<() => Promise<unknown>>()
  const ctx = new Invocation({ MODEL: { run } })
  const call = (
    op: string,
    args: Record<string, unknown> = {},
    body: Uint8Array = json({ prompt: 'hi' }),
  ) => runAiCall(op, { binding: 'MODEL', model: 'test/model', ...args }, body, ctx)
  return { ctx, run, call }
}

describe('Workers AI binding', () => {
  it('passes model-specific JSON directly and only sets requested gateway options', async () => {
    const { run, call } = mockAi()
    const input = { messages: [{ role: 'user', content: 'こんにちは' }], max_tokens: 32 }
    const output = { response: 'hello', usage: { total_tokens: 12 } }
    run.mockResolvedValueOnce(output).mockResolvedValueOnce([0.5, -0.5])
    expect(await call('ai.run', { options: {} }, json(input))).toEqual(json(output))
    expect(run).toHaveBeenCalledWith('test/model', input)
    const gateway = {
      id: 'test',
      skip_cache: false,
      cache_ttl: 0,
      collect_log: false,
      cache_key: 'key',
      metadata: { tag: 'sample' },
    }
    expect(await call('ai.run', { options: { gateway } })).toEqual(json([0.5, -0.5]))
    expect(run).toHaveBeenLastCalledWith(
      'test/model',
      { prompt: 'hi' },
      {
        gateway: {
          id: 'test',
          skipCache: false,
          cacheTtl: 0,
          collectLog: false,
          cacheKey: 'key',
          metadata: { tag: 'sample' },
        },
      },
    )
  })

  it('adds stream:true to the input and registers a cancellable stream without consuming it', async () => {
    const { run, call, ctx } = mockAi()
    const cancel = vi.fn<() => void>()
    const chunk = new TextEncoder().encode('data: first\n\n')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
      },
      cancel,
    })
    run.mockResolvedValueOnce(source)
    expect(await call('ai.stream', { options: { gateway: { id: 'test' } } })).toEqual(
      json({ id: 1 }),
    )
    expect(run).toHaveBeenCalledWith(
      'test/model',
      { prompt: 'hi', stream: true },
      { gateway: { id: 'test' } },
    )
    expect(source.locked).toBe(false)
    expect(await ctx.streams.run('stream.read', 1)).toEqual(chunk)
    await ctx.streams.run('stream.cancel', 1)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('exposes binary model output without adding a text streaming flag', async () => {
    const { run, call, ctx } = mockAi()
    const bytes = Uint8Array.of(0, 255, 1)
    const source = new ReadableStream<Uint8Array>()
    run
      .mockResolvedValueOnce(source)
      .mockResolvedValueOnce(bytes.buffer)
      .mockResolvedValueOnce(bytes.subarray(1, 2))
    expect(await call('ai.binary')).toEqual(json({ id: 1 }))
    expect(run).toHaveBeenCalledWith('test/model', { prompt: 'hi' })
    expect(ctx.streams.take(1)).toBe(source)
    expect(await call('ai.binary')).toEqual(json({ id: 2 }))
    expect(await ctx.streams.run('stream.read', 2)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
    expect(await call('ai.binary')).toEqual(json({ id: 3 }))
    expect(await ctx.streams.run('stream.read', 3)).toEqual(Uint8Array.of(255))
  })

  it('rejects invalid calls before invoking a model', async () => {
    const { run, call } = mockAi()
    await expect(call('ai.other')).rejects.toThrow('Unknown AI operation')
    await expect(call('ai.run', { binding: 'missing' })).rejects.toThrow(MissingBinding)
    await expect(call('ai.run', { binding: 'toString' })).rejects.toThrow(MissingBinding)
    await expect(call('ai.run', { model: '' })).rejects.toThrow('model')
    await expect(call('ai.run', {}, json(null))).rejects.toThrow('input')
    await expect(call('ai.run', {}, json([]))).rejects.toThrow('input')
    await expect(call('ai.run', {}, json({ stream: true }))).rejects.toThrow('stream flag')
    await expect(call('ai.run', {}, Uint8Array.of(255))).rejects.toThrow(TypeError)
    await expect(call('ai.run', {}, Uint8Array.of(123))).rejects.toThrow(SyntaxError)
    const withGateway = (gateway: unknown) => call('ai.stream', { options: { gateway } })
    await expect(withGateway({})).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', cache_ttl: -1 })).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', skip_cache: 'true' })).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', metadata: [] })).rejects.toThrow('gateway')
    expect(run).not.toHaveBeenCalled()
  })

  it('propagates failures and rejects responses of the wrong kind', async () => {
    const { run, call } = mockAi()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    run
      .mockRejectedValueOnce(new Error('inference failed'))
      .mockResolvedValueOnce(new ReadableStream({ cancel }))
      .mockResolvedValueOnce(Uint8Array.of(255))
      .mockResolvedValue({ response: 'not a stream' })
    await expect(call('ai.run')).rejects.toThrow('inference failed')
    await expect(call('ai.run')).rejects.toThrow('Unexpected AI stream')
    expect(cancel).toHaveBeenCalledTimes(1)
    await expect(call('ai.run')).rejects.toThrow('Unexpected AI bytes')
    await expect(call('ai.stream')).rejects.toThrow('Invalid AI result')
    await expect(call('ai.binary')).rejects.toThrow('Invalid AI result')
  })
})

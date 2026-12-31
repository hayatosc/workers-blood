import { describe, expect, it, vi } from 'vitest'
import { Invocation, MissingBinding, json } from './invocation.ts'
import { runKvCall } from './kv.ts'

function namespace() {
  const kv = {
    get: vi.fn<() => Promise<ReadableStream<Uint8Array> | string | null>>(),
    put: vi.fn<() => Promise<void>>(),
    delete: vi.fn<() => Promise<void>>(),
    list: vi.fn<() => Promise<unknown>>(),
  }
  const ctx = new Invocation({ KV: kv })
  const call = (op: string, args: Record<string, unknown> = {}, body = new Uint8Array()) =>
    runKvCall(op, { binding: 'KV', ...args }, body, ctx)
  return { kv, ctx, call }
}

describe('KV namespace calls', () => {
  it('distinguishes misses, empty streams and binary chunks with a cache TTL', async () => {
    const { call, ctx, kv } = namespace()
    kv.get.mockResolvedValueOnce(null)
    expect(await call('kv.get', { key: 'missing', cache_ttl: 0 })).toEqual(json(null))
    expect(kv.get).toHaveBeenCalledWith('missing', { type: 'stream' })
    const bytes = new Uint8Array([0, 255])
    kv.get.mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.enqueue(bytes)
          controller.close()
        },
      }),
    )
    expect(await call('kv.get', { key: 'blob', cache_ttl: 120 })).toEqual(json({ id: 1 }))
    expect(kv.get).toHaveBeenCalledWith('blob', { type: 'stream', cacheTtl: 120 })
    expect(await ctx.streams.run('stream.read', 1)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 1)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 1)).toHaveLength(0)
    kv.get.mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close()
        },
      }),
    )
    expect(await call('kv.get', { key: 'empty' })).toEqual(json({ id: 2 }))
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
  })

  it('uses native text mode without interpreting the returned string as a stream', async () => {
    const { call, kv } = namespace()
    kv.get
      .mockResolvedValueOnce('\uFEFF\uFFFD')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('network failure'))
    expect(await call('kv.text', { key: 'a', cache_ttl: 120 })).toEqual(json('\uFEFF\uFFFD'))
    expect(kv.get).toHaveBeenCalledWith('a', { type: 'text', cacheTtl: 120 })
    expect(await call('kv.text', { key: 'b' })).toEqual(json(null))
    expect(kv.get).toHaveBeenCalledWith('b', { type: 'text' })
    await expect(call('kv.text', { key: 'c' })).rejects.toThrow('network failure')
  })

  it('passes raw put bytes, absolute and relative expiration, and omits zero options', async () => {
    const { call, kv } = namespace()
    const bytes = new Uint8Array([255, 0, 65])
    await call('kv.put', { key: 'a', expiration: 2100000000, expiration_ttl: 120 }, bytes)
    expect(kv.put).toHaveBeenCalledWith('a', bytes, { expiration: 2100000000, expirationTtl: 120 })
    await call('kv.put', { key: 'b', expiration: 0, expiration_ttl: 0 }, bytes)
    expect(kv.put).toHaveBeenCalledWith('b', bytes, {})
    await call('kv.delete', { key: 'a' })
    expect(kv.delete).toHaveBeenCalledWith('a')
  })

  it('preserves opaque cursors, names and expirations even across empty pages', async () => {
    const { call, kv } = namespace()
    kv.list.mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'abc+/=' })
    expect(await call('kv.list', { limit: 0, prefix: '', cursor: '' })).toEqual(
      json({ keys: [], list_complete: false, cursor: 'abc+/=' }),
    )
    expect(kv.list).toHaveBeenCalledWith({})
    kv.list.mockResolvedValueOnce({
      keys: [{ name: 'a\nb' }, { name: 'a2', expiration: 99 }],
      list_complete: true,
    })
    const opts = { prefix: 'a', cursor: 'abc+/=', limit: 2 }
    expect(await call('kv.list', opts)).toEqual(
      json({
        keys: [
          { name: 'a\nb', expiration: 0 },
          { name: 'a2', expiration: 99 },
        ],
        list_complete: true,
        cursor: '',
      }),
    )
    expect(kv.list).toHaveBeenCalledWith(opts)
  })

  it('propagates missing bindings and invalid pages as errors', async () => {
    const { kv, call } = namespace()
    expect(await call('kv.check')).toEqual(json(true))
    await expect(call('kv.check', { binding: 'unknown' })).rejects.toBeInstanceOf(MissingBinding)
    await expect(call('kv.list', { limit: 1001 })).rejects.toThrow('Invalid KV list options')
    kv.list.mockResolvedValueOnce({ keys: [], list_complete: false })
    await expect(call('kv.list')).rejects.toThrow('Invalid KV list result')
  })

  it.each(['get', 'put', 'delete', 'list'] as const)('propagates %s failures', async (op) => {
    const { kv, call } = namespace()
    kv[op].mockRejectedValueOnce(new Error('network failure'))
    await expect(call(`kv.${op}`, { key: 'k' })).rejects.toThrow('network failure')
  })
})

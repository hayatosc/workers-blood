import { describe, expect, it, vi } from 'vitest'
import { WireReader, decodeWireText } from './abi.ts'
import { Invocation, MissingBinding, json } from './invocation.ts'
import { runKvCall } from './kv.ts'

function readBatch(bytes: Uint8Array, count: number) {
  const reader = new WireReader(bytes)
  const size = reader.readU32()
  const values = Array.from({ length: count }, () => (reader.readU8() ? reader.readStr() : null))
  const tail = bytes.subarray(reader.pos)
  const metadata: unknown = tail.length ? JSON.parse(decodeWireText(tail)) : undefined
  return { size, values, metadata }
}

function namespace() {
  const kv = {
    get: vi.fn<(key: string | string[], options: unknown) => Promise<unknown>>(),
    getWithMetadata: vi.fn<() => Promise<unknown>>(),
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
    expect(await call('kv.get', { key: 'missing' })).toEqual(json(null))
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
    expect(await call('kv.get', { key: 'blob', cacheTtl: 120 })).toEqual(json({ id: 1 }))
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

  it('reads a stream and typed metadata in one call without locking the body', async () => {
    const { call, ctx, kv } = namespace()
    const value = new ReadableStream<Uint8Array>()
    kv.getWithMetadata
      .mockResolvedValueOnce({ value, metadata: false, cacheStatus: 'MISS' })
      .mockResolvedValueOnce({ value: null, metadata: null })
    const args = { key: 'raw', cacheTtl: 60 }
    expect(await call('kv.stream_metadata', args)).toEqual(
      Uint8Array.of(1, 0, 0, 0, ...json({ metadata: false, cache_status: 'MISS' })),
    )
    expect(kv.getWithMetadata).toHaveBeenCalledExactlyOnceWith('raw', {
      type: 'stream',
      cacheTtl: 60,
    })
    expect(kv.get).not.toHaveBeenCalled()
    expect(ctx.streams.take(1)).toBe(value)
    expect(value.locked).toBe(false)
    await value.cancel()
    expect(await call('kv.stream_metadata', args)).toHaveLength(0)
    expect(() => ctx.streams.take(2)).toThrow('Unknown stream')
  })

  it('does not publish a reader when the binding returns a locked stream', async () => {
    const { call, ctx, kv } = namespace()
    const bytes = Uint8Array.of(92)
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes)
        c.close()
      },
    })
    const owner = source.getReader()
    kv.get.mockResolvedValueOnce(source)
    kv.getWithMetadata.mockResolvedValueOnce({ value: source, metadata: null })
    await expect(call('kv.get', { key: 'locked' })).rejects.toThrow('locked')
    await expect(call('kv.stream_metadata', { key: 'locked' })).rejects.toThrow('locked')
    expect(await owner.read()).toEqual({ value: bytes, done: false })
    owner.releaseLock()
    expect(ctx.streams.add(new ReadableStream<Uint8Array>())).toEqual({ id: 1 })
  })

  it('cancels a KV stream if metadata cannot cross the bridge', async () => {
    const { call, ctx, kv } = namespace()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    const value = new ReadableStream<Uint8Array>({ cancel })
    kv.getWithMetadata.mockResolvedValueOnce({ value, metadata: 1n })
    await expect(call('kv.stream_metadata', { key: 'raw' })).rejects.toThrow(TypeError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('uses native text mode without interpreting the returned string as a stream', async () => {
    const { call, kv } = namespace()
    kv.get
      .mockResolvedValueOnce('\uFEFF\uFFFD')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('network failure'))
    expect(await call('kv.text', { key: 'a', cacheTtl: 120 })).toEqual(
      Uint8Array.of(239, 187, 191, 239, 191, 189, 6, 0, 0, 0),
    )
    expect(kv.get).toHaveBeenCalledWith('a', { type: 'text', cacheTtl: 120 })
    expect(await call('kv.text', { key: 'b' })).toEqual(new Uint8Array())
    expect(kv.get).toHaveBeenCalledWith('b', { type: 'text' })
    await expect(call('kv.text', { key: 'c' })).rejects.toThrow('network failure')
  })

  it('keeps single-key text raw and records its UTF-8 length after the optional metadata', async () => {
    const { call, kv } = namespace()
    const text = '\0'.repeat(16383) + '🍵茶'
    const bytes = new TextEncoder().encode(text)
    const metadata = { label: '茶', cache_status: 'mine' }
    kv.get.mockResolvedValueOnce('')
    kv.getWithMetadata
      .mockResolvedValueOnce({ value: text, metadata })
      .mockResolvedValueOnce({ value: '', metadata: null })
      .mockResolvedValueOnce({ value: null, metadata: null })
    const result = await call('kv.metadata', { key: 'a' })
    expect(result.subarray(0, bytes.length)).toEqual(bytes)
    expect(result.subarray(bytes.length, -4)).toEqual(json({ metadata }))
    expect(new DataView(result.buffer).getUint32(result.length - 4, true)).toBe(bytes.length)
    expect(await call('kv.text', { key: 'b' })).toEqual(new Uint8Array(4))
    expect(await call('kv.metadata', { key: 'b' })).toEqual(
      Uint8Array.of(...json({ metadata: null }), 0, 0, 0, 0),
    )
    expect(await call('kv.metadata', { key: 'c' })).toEqual(new Uint8Array())
  })

  it('forwards the original cache status and ignores absent status fields', async () => {
    const { call, kv } = namespace()
    kv.list
      .mockResolvedValueOnce({ keys: [], list_complete: true, cacheStatus: 'New-Status' })
      .mockResolvedValueOnce({ keys: [], list_complete: true, cacheStatus: null })
      .mockResolvedValueOnce({ keys: [], list_complete: true, cacheStatus: 23 })
    expect(await call('kv.list')).toEqual(
      json({ keys: [], list_complete: true, cache_status: 'New-Status' }),
    )
    expect(await call('kv.list')).toEqual(json({ keys: [], list_complete: true }))
    await expect(call('kv.list')).rejects.toThrow('Invalid KV cache status')
  })

  it('snapshots raw bytes before writing and forwards native expiration options', async () => {
    const { call, kv } = namespace()
    const bytes = new Uint8Array([255, 0, 65])
    const view = Uint8Array.of(1, ...bytes, 2).subarray(1, -1)
    const put = call('kv.put', { key: 'a', options: { expirationTtl: 120 } }, view)
    view.fill(0)
    expect(await put).toEqual(json(bytes.length))
    expect(kv.put).toHaveBeenCalledWith('a', bytes, { expirationTtl: 120 })
    await call('kv.put', { key: 'b', options: {} }, bytes)
    expect(kv.put).toHaveBeenCalledWith('b', bytes, {})
    await call('kv.delete', { key: 'a' })
    expect(kv.delete).toHaveBeenCalledWith('a')
  })

  it('collects the unread suffix before handing bytes to KV', async () => {
    const { ctx, call, kv } = namespace()
    const { id } = ctx.streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(0, 1, 2))
          controller.enqueue(new Uint8Array())
          controller.enqueue(Uint8Array.of(3, 4))
          controller.close()
        },
      }),
    )
    expect(await ctx.streams.run('stream.readInto', id, 2)).toEqual(Uint8Array.of(0, 1))
    expect(await call('kv.put', { key: 'rest', stream: id })).toEqual(json(3))
    expect(kv.put).toHaveBeenCalledExactlyOnceWith('rest', Uint8Array.of(2, 3, 4), {})
    expect(await ctx.streams.run('stream.read', id)).toHaveLength(0)
    expect(await call('kv.put', { key: 'empty', stream: id })).toEqual(json(0))
    expect(kv.put).toHaveBeenLastCalledWith('empty', new Uint8Array(), {})
  })

  it('reports the full overflowing chunk and discards the rest', async () => {
    const { ctx } = namespace()
    const cancel = vi.fn<() => void>()
    const { id } = ctx.streams.add(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2))
          controller.enqueue(Uint8Array.of(3, 4, 5, 6, 7))
        },
        cancel,
      }),
    )
    expect(await ctx.streams.collect(id, 3)).toBe(7)
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
  })

  it('rejects absolute deadlines under 60 seconds before writing', async () => {
    const { call, kv } = namespace()
    const now = 1_900_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
    try {
      expect(await call('kv.put', { key: 'a', options: { expiration: now - 1 } })).toEqual(
        json(null),
      )
      expect(await call('kv.put', { key: 'a', options: { expiration: now + 59 } })).toEqual(
        json(null),
      )
      expect(kv.put).not.toHaveBeenCalled()
      expect(await call('kv.put', { key: 'a', options: { expiration: now + 60 } })).toEqual(json(0))
      expect(kv.put).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('puts JSON metadata with raw bytes, TTLs and a 1024-byte UTF-8 boundary', async () => {
    const { call, kv } = namespace()
    const bytes = Uint8Array.of(0, 255)
    const metadata = { label: 'é'.repeat(506) }
    const args = { key: 'key', options: { expirationTtl: 60, metadata } }
    expect(json(metadata)).toHaveLength(1024)
    await call('kv.put', args, bytes)
    expect(kv.put).toHaveBeenCalledWith('key', bytes, { metadata, expirationTtl: 60 })
    await call(
      'kv.put',
      { key: 'key', options: { expiration: 2100000000, metadata: false } },
      bytes,
    )
    expect(kv.put).toHaveBeenCalledWith('key', bytes, { metadata: false, expiration: 2100000000 })
    await expect(call('kv.put', { key: 'key', options: [] })).rejects.toThrow('Invalid KV options')
    await expect(
      call('kv.put', { key: 'key', options: { expiration: 'tomorrow' } }),
    ).rejects.toThrow('Invalid KV expiration')
    expect(kv.put).toHaveBeenCalledTimes(2)
  })

  it('rejects lossy metadata before calling put and preserves large IDs encoded as text', async () => {
    const { call, kv } = namespace()
    await Promise.all(
      ['{"id":9007199254740993}', '[-9007199254740993]', '1e500'].map((encoded) =>
        expect(
          call('kv.put', { key: 'a', options: { metadata: JSON.parse(encoded) as unknown } }),
        ).rejects.toThrow(TypeError),
      ),
    )
    expect(kv.put).not.toHaveBeenCalled()
    const metadata = { id: '18446744073709551615', n: Number.MAX_SAFE_INTEGER }
    await call('kv.put', { key: 'a', options: { metadata } })
    expect(kv.put).toHaveBeenCalledExactlyOnceWith('a', new Uint8Array(), { metadata })
  })

  it.each([{ id: 2 ** 53 }, [NaN], new Date(0), new Map()].map((metadata) => ({ metadata })))(
    'rejects lossy metadata on individual, bulk, stream and list reads %#',
    async ({ metadata }) => {
      const { call, kv, ctx } = namespace()
      const cancel = vi.fn<() => void>()
      const value = new ReadableStream<Uint8Array>({ cancel })
      const text = { value: 'v', metadata }
      kv.getWithMetadata
        .mockResolvedValueOnce(text)
        .mockResolvedValueOnce(new Map([['a', text]]))
        .mockResolvedValueOnce({ value, metadata })
      kv.list.mockResolvedValue({ keys: [{ name: 'a', metadata }], list_complete: true })
      await expect(call('kv.metadata', { key: 'a' })).rejects.toThrow(TypeError)
      await expect(call('kv.bulk_metadata', { keys: ['a'] })).rejects.toThrow(TypeError)
      await expect(call('kv.stream_metadata', { key: 'a' })).rejects.toThrow(TypeError)
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
      await expect(call('kv.list_metadata')).rejects.toThrow(TypeError)
      expect(await call('kv.list')).toEqual(
        json({
          keys: [{ name: 'a', expiration: 0 }],
          list_complete: true,
        }),
      )
    },
  )

  it('reads plain values in one get without requiring metadata support', async () => {
    const { kv } = namespace()
    const ctx = new Invocation({ KV: { ...kv, getWithMetadata: undefined } })
    const keys = ['absent', 'empty', '雪', 'empty']
    kv.get.mockResolvedValueOnce(
      new Map([
        ['雪', '☕'],
        ['empty', ''],
        ['absent', null],
      ]),
    )
    const args = { binding: 'KV', keys, cacheTtl: 30 }
    const batch = await runKvCall('kv.bulk_text', args, new Uint8Array(), ctx)
    expect(readBatch(batch, keys.length)).toEqual({ size: 3, values: [null, '', '☕', ''] })
    expect(kv.get).toHaveBeenCalledExactlyOnceWith(keys, { type: 'text', cacheTtl: 30 })
  })

  it.each(['kv.bulk_text', 'kv.bulk_metadata'])(
    'counts repeated UTF-8 values before serializing a large %s response',
    async (op) => {
      const { call, kv } = namespace()
      const value = '雪'.repeat(88_000)
      kv.get.mockResolvedValueOnce(new Map([['x', value]]))
      kv.getWithMetadata.mockResolvedValueOnce(new Map([['x', { value, metadata: null }]]))
      const reply = await call(op, { keys: Array.from({ length: 100 }, () => 'x') })
      expect(reply.byteLength).toBe(4)
      expect(readBatch(reply, 0)).toEqual({ size: 26_400_000, values: [] })
    },
  )

  it('writes raw UTF-8 across a scratch buffer boundary without JSON expansion', async () => {
    const { call, kv } = namespace()
    const text = '\uFEFF' + '\0'.repeat(16380) + '🍵\r\n"\\'
    const value = new TextEncoder().encode(text)
    kv.get.mockResolvedValueOnce(new Map([['x', text]]))
    const result = await call('kv.bulk_text', { keys: ['x'] })
    expect(result.buffer.byteLength).toBe(9 + value.length)
    expect(readBatch(result, 1)).toEqual({ size: value.length, values: [text] })
  })

  it('rejects malformed plain batches and propagates binding failures', async () => {
    const { call, kv } = namespace()
    const args = { keys: ['x'] }
    kv.get
      .mockResolvedValueOnce({ x: '' })
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['x', false]]))
      .mockRejectedValueOnce(new Error('read failed'))
    await expect(call('kv.bulk_text', args)).rejects.toThrow('Invalid KV bulk result')
    await expect(call('kv.bulk_text', args)).rejects.toThrow('Invalid KV text')
    await expect(call('kv.bulk_text', args)).rejects.toThrow('Invalid KV text')
    await expect(call('kv.bulk_text', args)).rejects.toThrow('read failed')
  })

  it('dispatches a whole plain batch in order', async () => {
    const { call, kv } = namespace()
    const keys = Array.from({ length: 100 }, () => 'x')
    expect(readBatch(await call('kv.bulk_text', { keys: [] }), 0)).toEqual({ size: 0, values: [] })
    await expect(call('kv.bulk_text', { keys: ['a', 1] })).rejects.toThrow(TypeError)
    kv.get.mockResolvedValueOnce(new Map([['x', 'ok']]))
    expect(readBatch(await call('kv.bulk_text', { keys }), keys.length)).toEqual({
      size: 200,
      values: keys.map(() => 'ok'),
    })
    expect(kv.get).toHaveBeenCalledExactlyOnceWith(keys, { type: 'text' })
    expect(kv.get.mock.calls[0][0]).toBe(keys)
  })

  it('distinguishes misses, false metadata and empty text in one ordered bulk read', async () => {
    const { call, kv } = namespace()
    const empty = { value: '', metadata: null }
    const tagged = { value: 'hello', metadata: false }
    kv.getWithMetadata
      .mockResolvedValueOnce({ ...tagged, cacheStatus: 'HIT' })
      .mockResolvedValueOnce(
        new Map<string, unknown>([
          ['a', tagged],
          ['b', empty],
          ['missing', null],
        ]),
      )
    expect(await call('kv.metadata', { key: 'a' })).toEqual(
      Uint8Array.of(
        ...new TextEncoder().encode('hello'),
        ...json({ metadata: false, cache_status: 'HIT' }),
        5,
        0,
        0,
        0,
      ),
    )
    expect(kv.getWithMetadata).toHaveBeenCalledWith('a', { type: 'text' })
    const keys = ['missing', 'b', 'a', 'b']
    const batch = await call('kv.bulk_metadata', { keys, cacheTtl: 30 })
    expect(readBatch(batch, keys.length)).toEqual({
      size: 5,
      values: [null, '', 'hello', ''],
      metadata: [
        { metadata: null, missing: true },
        { metadata: null },
        { metadata: false },
        { metadata: null },
      ],
    })
    expect(kv.getWithMetadata).toHaveBeenCalledWith(keys, { type: 'text', cacheTtl: 30 })
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(2)
  })

  it('reads metadata batches in key order', async () => {
    const { call, kv } = namespace()
    const keys = Array.from({ length: 100 }, (_, i) => `key:${i}`)
    const miss = { value: null, metadata: null }
    kv.getWithMetadata.mockResolvedValueOnce(new Map(keys.map((key) => [key, miss])))
    expect(readBatch(await call('kv.bulk_metadata', { keys }), keys.length)).toEqual({
      size: 0,
      values: keys.map(() => null),
      metadata: keys.map(() => ({ metadata: null, missing: true })),
    })
    expect(readBatch(await call('kv.bulk_metadata', { keys: [] }), 0)).toEqual({
      size: 0,
      values: [],
      metadata: [],
    })
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(1)
  })

  it.each([null, { value: 1, metadata: null }, { value: null, metadata: {} }, { value: '' }])(
    'rejects malformed metadata result %#',
    async (entry) => {
      const { call, kv } = namespace()
      kv.getWithMetadata.mockResolvedValueOnce(entry)
      await expect(call('kv.metadata', { key: 'a' })).rejects.toThrow('Invalid KV metadata result')
    },
  )

  it('does not turn missing map entries or failures into KV misses', async () => {
    const { call, kv } = namespace()
    kv.getWithMetadata.mockResolvedValueOnce(new Map()).mockResolvedValueOnce({})
    await expect(call('kv.bulk_metadata', { keys: ['a'] })).rejects.toThrow(
      'Invalid KV metadata result',
    )
    await expect(call('kv.bulk_metadata', { keys: ['a'] })).rejects.toThrow(
      'Invalid KV bulk result',
    )
    kv.getWithMetadata.mockRejectedValueOnce(new Error('network failure'))
    await expect(call('kv.bulk_metadata', { keys: ['a'] })).rejects.toThrow('network failure')
  })

  it('preserves opaque cursors, names and expirations even across empty pages', async () => {
    const { call, kv } = namespace()
    kv.list.mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'abc+/=' })
    expect(await call('kv.list', { options: {} })).toEqual(
      json({ keys: [], list_complete: false, cursor: 'abc+/=' }),
    )
    expect(kv.list).toHaveBeenCalledWith({})
    kv.list.mockResolvedValueOnce({
      keys: [{ name: 'a\nb' }, { name: 'a2', expiration: 99 }],
      list_complete: true,
    })
    const opts = { prefix: 'a', cursor: 'abc+/=', limit: 2 }
    expect(await call('kv.list', { options: opts })).toEqual(
      json({
        keys: [
          { name: 'a\nb', expiration: 0 },
          { name: 'a2', expiration: 99 },
        ],
        list_complete: true,
      }),
    )
    expect(kv.list).toHaveBeenCalledWith(opts)
  })

  it('returns metadata only on request without a read per key', async () => {
    const { kv, call } = namespace()
    const keys = [
      { name: 'a', metadata: false },
      { name: 'b', metadata: 0 },
      { name: 'c', metadata: '' },
      { name: 'd' },
      { name: 'e', expiration: 123, metadata: { label: '雪' } },
    ]
    const page = { keys, list_complete: false, cursor: 'next+/=' }
    kv.list.mockResolvedValue(page)
    expect(await call('kv.list_metadata', { options: { limit: 5 } })).toEqual(
      json({
        ...page,
        keys: [
          { name: 'a', expiration: 0, metadata: false },
          { name: 'b', expiration: 0, metadata: 0 },
          { name: 'c', expiration: 0, metadata: '' },
          { name: 'd', expiration: 0, metadata: null },
          { name: 'e', expiration: 123, metadata: { label: '雪' } },
        ],
      }),
    )
    expect(kv.list).toHaveBeenCalledExactlyOnceWith({ limit: 5 })
    expect(kv.get).not.toHaveBeenCalled()
    expect(kv.getWithMetadata).not.toHaveBeenCalled()
    expect(await call('kv.list')).toEqual(
      json({ ...page, keys: keys.map(({ name, expiration = 0 }) => ({ name, expiration })) }),
    )
  })

  it('propagates missing bindings and invalid pages as errors', async () => {
    const { kv, call } = namespace()
    expect(await call('kv.check')).toEqual(json(true))
    await expect(call('kv.check', { binding: 'unknown' })).rejects.toBeInstanceOf(MissingBinding)
    kv.list.mockResolvedValueOnce({ keys: [], list_complete: 0 })
    await expect(call('kv.list')).rejects.toThrow('Invalid KV list result')
  })

  it.each(['get', 'put', 'delete', 'list'] as const)('propagates %s failures', async (op) => {
    const { kv, call } = namespace()
    kv[op].mockRejectedValueOnce(new Error('network failure'))
    await expect(call(`kv.${op}`, { key: 'k' })).rejects.toThrow('network failure')
  })
})

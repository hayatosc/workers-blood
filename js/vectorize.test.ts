import { describe, expect, it, vi } from 'vitest'
import { Invocation, json, MissingBinding } from './invocation.ts'
import { runVectorizeCall } from './vectorize.ts'

const vector = { id: 'é'.repeat(32), values: [0, -0.5] }
const options = { topK: 100, returnValues: false, returnMetadata: 'indexed' }

function setup() {
  const index = {
    insert: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'a' }),
    upsert: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'b' }),
    getByIds: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue([{ ...vector, values: new Float64Array(vector.values) }]),
    deleteByIds: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'c' }),
    query: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ count: 1, matches: [{ id: 'x', score: 0.5 }] }),
    queryById: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({
      count: 1,
      matches: [{ ...vector, score: 1, values: new Float32Array(vector.values) }],
    }),
  }
  const ctx = new Invocation({ INDEX: index })
  const run = async (op: string, payload: unknown, args: Record<string, unknown> = {}) => {
    const result = await runVectorizeCall(
      `vectorize.${op}`,
      { binding: 'INDEX', ...args },
      json(payload),
      ctx,
    )
    return JSON.parse(new TextDecoder().decode(result)) as unknown
  }
  return { ctx, index, run }
}

describe('runVectorizeCall', () => {
  it('normalizes numeric describe progress without renaming platform fields', async () => {
    const describeIndex = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      dimensions: 1536,
      vectorCount: 0,
      metric: 'cosine',
      processedUpToDatetime: 0,
      processedUpToMutation: Number.MAX_SAFE_INTEGER,
    })
    const ctx = new Invocation({ INDEX: { describe: describeIndex } })
    const raw = await runVectorizeCall(
      'vectorize.describe',
      { binding: 'INDEX' },
      new Uint8Array(),
      ctx,
    )
    expect(JSON.parse(new TextDecoder().decode(raw))).toEqual({
      dimensions: 1536,
      vectorCount: 0,
      metric: 'cosine',
      processedUpToDatetime: '0',
      processedUpToMutation: String(Number.MAX_SAFE_INTEGER),
    })
    expect(describeIndex).toHaveBeenCalledExactlyOnceWith()
  })

  it('passes vectors, identifiers and query options through with binding receivers', async () => {
    const { index, run } = setup()
    const metadata = { title: 'Book', data: { tags: ['red', 'blue'] }, count: 2, valid: true }
    const vectors = [{ ...vector, namespace: null, metadata }]
    expect(await run('insert', vectors)).toEqual({ mutationId: 'a' })
    expect(index.insert).toHaveBeenCalledExactlyOnceWith(vectors)
    expect(index.insert.mock.contexts[0]).toBe(index)
    expect(await run('upsert', [vector])).toEqual({ mutationId: 'b' })
    expect(await run('delete_by_ids', [vector.id])).toEqual({ mutationId: 'c' })

    const filter = {
      'data.tag': { $in: ['x', 'y', null] },
      price: { $gte: 2, $lt: 4 },
      flag: true,
    }
    expect(await run('query', [1], { ...options, filter })).toEqual({
      count: 1,
      matches: [{ id: 'x', score: 0.5 }],
    })
    expect(index.query).toHaveBeenCalledExactlyOnceWith([1], { ...options, filter })
    expect(index.query.mock.contexts[0]).toBe(index)
  })

  it('converts typed arrays in host results to JSON arrays', async () => {
    const { index, run } = setup()
    expect(await run('get_by_ids', [vector.id])).toEqual([vector])
    expect(
      await run('query_by_id', vector.id, { ...options, topK: 50, returnValues: true }),
    ).toEqual({
      count: 1,
      matches: [{ ...vector, score: 1 }],
    })
    const large = { id: 'large', values: new Float32Array([2 ** 90, -(2 ** 90)]) }
    index.getByIds.mockResolvedValueOnce([large])
    expect(await run('get_by_ids', [large.id])).toEqual([
      { id: 'large', values: [2 ** 90, -(2 ** 90)] },
    ])
  })

  it('drops undefined host properties but rejects values JSON cannot represent', async () => {
    const { index, run } = setup()
    index.insert.mockResolvedValueOnce({ mutationId: 'a', extra: undefined })
    expect(await run('insert', [vector])).toEqual({ mutationId: 'a' })
    await Promise.all(
      [
        { mutationId: 'a', unsafe: 2 ** 53 },
        { mutationId: 'a', bigint: 1n },
        { mutationId: 'a', date: new Date(0) },
        { mutationId: 'a', sparse: Array<unknown>(1) },
      ].map(async (invalid) => {
        index.insert.mockResolvedValueOnce(invalid)
        await expect(run('insert', [vector])).rejects.toThrow(TypeError)
      }),
    )
  })

  it('preserves binding and platform failures', async () => {
    const { ctx, index, run } = setup()
    await expect(run('insert', [vector], { binding: 'missing' })).rejects.toThrow(MissingBinding)
    await expect(
      runVectorizeCall('vectorize.insert', { binding: 'INDEX' }, new Uint8Array([255]), ctx),
    ).rejects.toThrow('valid for encoding')
    await expect(
      runVectorizeCall(
        'vectorize.insert',
        { binding: 'OTHER' },
        json([vector]),
        new Invocation({ OTHER: {} }),
      ),
    ).rejects.toThrow('Invalid insert binding')
    index.insert.mockRejectedValueOnce(new Error('index busy'))
    await expect(run('insert', [vector])).rejects.toThrow('index busy')
  })
})

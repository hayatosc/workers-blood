import { describe, expect, it, vi } from 'vitest'
import { Invocation, json, MissingBinding } from './invocation.ts'
import { runVectorizeCall } from './vectorize.ts'

const query = { top_k: 100, return_values: false, return_metadata: 'indexed' }
const vector = { id: 'é'.repeat(32), values: [0, -0.5] }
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
    const decoded: unknown = JSON.parse(new TextDecoder().decode(result))
    return decoded
  }
  return { index, run }
}

describe('runVectorizeCall', () => {
  it.each([
    {
      date: '2024-07-22T18:25:44.442097Z',
      mutation: '0000aaaa-11bb-22cc-33dd-444444eeeeee',
      metric: 'cosine',
    },
    { date: 0, mutation: Number.MAX_SAFE_INTEGER, metric: undefined },
    { date: undefined, mutation: null, metric: null },
  ])('preserves index progress without rounding %#', async ({ date, mutation, metric }) => {
    const describeIndex = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      dimensions: 1536,
      vectorCount: 0,
      metric,
      processedUpToDatetime: date,
      processedUpToMutation: mutation,
    })
    const ctx = new Invocation({ INDEX: { describe: describeIndex } })
    const raw = await runVectorizeCall(
      'vectorize.describe',
      { binding: 'INDEX' },
      new Uint8Array(),
      ctx,
    )
    expect(raw).toEqual(
      json({
        dimensions: 1536,
        vector_count: 0,
        metric: metric ?? null,
        processed_up_to_datetime: date?.toString() ?? null,
        processed_up_to_mutation: mutation?.toString() ?? null,
      }),
    )
    expect(describeIndex).toHaveBeenCalledExactlyOnceWith()
  })

  it.each([
    { dimensions: 0 },
    { dimensions: 1537 },
    { dimensions: 1.5 },
    { vectorCount: -1 },
    { vectorCount: 2 ** 53 },
    { vectorCount: '1' },
    { metric: true },
    { processedUpToDatetime: new Date() },
    { processedUpToMutation: 2 ** 53 },
    { processedUpToMutation: {} },
  ])('rejects an invalid Vectorize description %#', async (invalid) => {
    const info = { vectorCount: 12, dimensions: 8, ...invalid }
    const ctx = new Invocation({ INDEX: { describe: () => Promise.resolve(info) } })
    await expect(
      runVectorizeCall('vectorize.describe', { binding: 'INDEX' }, new Uint8Array(), ctx),
    ).rejects.toThrow(TypeError)
  })

  it('requires a bodyless describe operation and preserves binding errors', async () => {
    const describeIndex = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('index busy'))
    const ctx = new Invocation({ INDEX: { describe: describeIndex }, OTHER: {} })
    const info = (binding: string, body = new Uint8Array()) =>
      runVectorizeCall('vectorize.describe', { binding }, body, ctx)
    await expect(info('missing')).rejects.toThrow(MissingBinding)
    await expect(info('OTHER')).rejects.toThrow('binding')
    await expect(info('INDEX', Uint8Array.of(0))).rejects.toThrow('body')
    expect(describeIndex).not.toHaveBeenCalled()
    await expect(info('INDEX')).rejects.toThrow('index busy')
    expect(describeIndex).toHaveBeenCalledOnce()
  })

  it('uses V2 mutation IDs, omits unset options and normalizes typed arrays', async () => {
    const { index, run } = setup()
    const metadata = { title: 'Book', data: { tags: ['red', 'blue'] }, count: 2, valid: true }
    expect(await run('insert', [{ ...vector, namespace: null, metadata }])).toEqual({
      mutation_id: 'a',
    })
    expect(index.insert).toHaveBeenCalledWith([{ ...vector, metadata }])
    expect(await run('upsert', [vector])).toEqual({ mutation_id: 'b' })
    expect(await run('get_by_ids', [vector.id])).toEqual([vector])
    expect(await run('delete_by_ids', [vector.id])).toEqual({ mutation_id: 'c' })
    expect(
      await run('query_by_id', vector.id, { ...query, top_k: 50, return_values: true }),
    ).toEqual({ count: 1, matches: [{ ...vector, score: 1 }] })
  })

  it('forwards equality, membership and combined range filters, including dotted paths', async () => {
    const { run, index } = setup()
    const filter = {
      'data.tag': { $in: ['x', 'y', null] },
      other: { $nin: [false] },
      price: { $gte: 2, $lt: 4 },
      status: { $ne: null },
      flag: true,
    }
    expect(await run('query', [1], { ...query, filter })).toEqual({
      count: 1,
      matches: [{ id: 'x', score: 0.5, values: null }],
    })
    expect(index.query).toHaveBeenCalledWith([1], {
      topK: 100,
      returnValues: false,
      returnMetadata: 'indexed',
      filter,
    })
  })

  it('rejects lossy integer metadata and filters before invoking Vectorize', async () => {
    const { index, run } = setup()
    const ctx = new Invocation({ INDEX: index })
    const rounded = new TextEncoder().encode(
      '[{"id":"a","values":[1],"metadata":{"id":9007199254740993}}]',
    )
    await expect(
      runVectorizeCall('vectorize.upsert', { binding: 'INDEX' }, rounded, ctx),
    ).rejects.toThrow('Invalid JSON number')
    await expect(
      run('insert', [{ ...vector, metadata: { nested: { id: -(2 ** 53) } } }]),
    ).rejects.toThrow('Invalid JSON number')
    const filter = { owner: { $in: [1, 2 ** 53] } }
    await expect(run('query', [0], { ...query, filter })).rejects.toThrow('Invalid JSON number')
    await expect(run('query_by_id', 'x', { ...query, filter })).rejects.toThrow(
      'Invalid JSON number',
    )
    expect(index.upsert).not.toHaveBeenCalled()
    expect(index.insert).not.toHaveBeenCalled()
    expect(index.query).not.toHaveBeenCalled()
    expect(index.queryById).not.toHaveBeenCalled()
  })

  it('preserves safe metadata boundaries and finite float32 coordinates outside that integer range', async () => {
    const { index, run } = setup()
    const metadata = {
      first: Number.MIN_SAFE_INTEGER,
      last: Number.MAX_SAFE_INTEGER,
      exact: '9007199254740993',
    }
    const item = { ...vector, values: [2 ** 90, -(2 ** 90)], metadata }
    expect(await run('insert', [item])).toEqual({ mutation_id: 'a' })
    expect(index.insert).toHaveBeenCalledWith([item])
    index.getByIds.mockResolvedValueOnce([item])
    expect(await run('get_by_ids', [item.id])).toEqual([item])
    await run('query', item.values, { ...query, filter: metadata })
    expect(index.query).toHaveBeenCalledWith(
      item.values,
      expect.objectContaining({ filter: metadata }),
    )
  })

  it.each([
    { nested: new Date() },
    { id: 2 ** 53 },
    { nested: { id: undefined } },
    { tags: Array<string>(3) },
  ])('rejects metadata that JSON would change on reads and matches %#', async (metadata) => {
    const { index, run } = setup()
    index.getByIds.mockResolvedValueOnce([{ ...vector, metadata }])
    index.query.mockResolvedValueOnce({ count: 1, matches: [{ id: 'a', score: 1, metadata }] })
    await expect(run('get_by_ids', [vector.id])).rejects.toThrow(TypeError)
    await expect(run('query', [1], query)).rejects.toThrow(TypeError)
  })

  it('accepts partial and reordered lookups but rejects extra IDs and inconsistent dimensions', async () => {
    const { index, run } = setup()
    const other = { id: 'b', values: [2, 3] }
    index.getByIds.mockResolvedValueOnce([other, vector])
    expect(await run('get_by_ids', [vector.id, 'missing', 'b'])).toEqual([other, vector])
    index.getByIds.mockResolvedValueOnce([other, other])
    expect(await run('get_by_ids', ['b', 'b'])).toEqual([other, other])
    index.getByIds.mockResolvedValueOnce([])
    expect(await run('get_by_ids', ['missing'])).toEqual([])
    index.getByIds.mockResolvedValueOnce([other])
    await expect(run('get_by_ids', [vector.id])).rejects.toThrow('id')
    index.getByIds.mockResolvedValueOnce([vector, vector])
    await expect(run('get_by_ids', [vector.id, 'missing'])).rejects.toThrow('id')
    index.getByIds.mockResolvedValueOnce([vector, { ...other, values: [2] }])
    await expect(run('get_by_ids', [vector.id, 'b'])).rejects.toThrow('dimensions')
  })

  it('checks dimensions against the query or the first returned vector', async () => {
    const { index, run } = setup()
    const match = { ...vector, score: 1 }
    const mixed = { count: 2, matches: [match, { id: 'b', score: 0, values: [0] }] }
    const options = { ...query, top_k: 5, return_values: true }
    index.query.mockResolvedValueOnce({ count: 1, matches: [match] })
    await expect(run('query', [1], options)).rejects.toThrow('dimensions')
    index.queryById.mockResolvedValueOnce(mixed)
    await expect(run('query_by_id', vector.id, options)).rejects.toThrow('dimensions')
  })

  it('rejects holes in returned vectors and matches instead of serializing them as null', async () => {
    const { index, run } = setup()
    index.getByIds.mockResolvedValueOnce(Array<unknown>(1))
    index.query.mockResolvedValueOnce({ count: 1, matches: Array<unknown>(1) })
    await expect(run('get_by_ids', [vector.id])).rejects.toThrow('vector')
    await expect(run('query', [1], query)).rejects.toThrow('match')
  })

  it('rejects invalid batches before invoking the index', async () => {
    const { run, index } = setup()
    const batches = [
      [],
      Array.from({ length: 1001 }, () => vector),
      [vector, { ...vector, values: [1] }],
      ...[[], [1e40], [null], Array(1537).fill(1)].map((values) => [{ ...vector, values }]),
      ...[
        { id: '' },
        { id: 'é'.repeat(33) },
        { namespace: 'é'.repeat(33) },
        { metadata: { a: 'é'.repeat(5117) } },
        { metadata: { 'bad.key': 1 } },
        { metadata: { a: [1] } },
      ].map((fields) => [{ ...vector, ...fields }]),
    ]
    await Promise.all(batches.map((bad) => expect(run('upsert', bad)).rejects.toThrow(TypeError)))
    expect(index.upsert).not.toHaveBeenCalled()
    await expect(run('delete_by_ids', ['ok', ''])).rejects.toThrow(TypeError)
    expect(index.deleteByIds).not.toHaveBeenCalled()
    await run('upsert', [
      { ...vector, metadata: { a: 'é'.repeat(5116) }, values: Array(1536).fill(0) },
    ])
  })

  it('enforces compact filter size, field names, operator combinations and topK bounds', async () => {
    const { run, index } = setup()
    const options = [
      { top_k: 0 },
      { top_k: 101 },
      { top_k: 0.5 },
      { return_metadata: true },
      { return_metadata: 'all', top_k: 51 },
      { return_values: true, top_k: 51 },
      ...[
        {},
        { '': 1 },
        { $x: 1 },
        { 'a..b': 1 },
        { ['a'.repeat(513)]: 1 },
        { a: 'é'.repeat(1020) },
        { a: { $in: 1 } },
        { a: { $gt: true } },
        { a: { $gt: 1, $gte: 2 } },
        { a: { $eq: 'x', $ne: 'y' } },
        { a: { $bad: 1 } },
      ].map((filter) => ({ filter })),
    ]
    await Promise.all(
      options.map((fields) =>
        expect(run('query', [1], { ...query, ...fields })).rejects.toThrow(TypeError),
      ),
    )
    expect(index.query).not.toHaveBeenCalled()
    await run('query', [1], { ...query, filter: { a: 'a'.repeat(2039) } })
  })

  it('rejects missing bindings, malformed wire data, V1 mutations and invalid matches', async () => {
    const { run, index } = setup()
    await expect(run('insert', [vector], { binding: 'missing' })).rejects.toThrow(MissingBinding)
    await expect(
      runVectorizeCall(
        'vectorize.insert',
        { binding: 'INDEX' },
        new Uint8Array([255]),
        new Invocation({ INDEX: index }),
      ),
    ).rejects.toThrow(TypeError)
    index.insert.mockResolvedValueOnce({ count: 1, ids: ['a'] })
    await expect(run('insert', [vector])).rejects.toThrow('mutation')
    index.query.mockResolvedValueOnce({ count: 1, matches: [{ id: 'x', score: Infinity }] })
    await expect(run('query', [1], query)).rejects.toThrow('match')
  })
})

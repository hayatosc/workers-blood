import { expect, it, vi } from 'vitest'
import worker from './worker.ts'

it('reads Vectorize index progress through Blood without sending a vector', async () => {
  const path = 'https://app/vectors/describe'
  const describeIndex = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValueOnce({ dimensions: 768, vectorCount: 0 })
    .mockResolvedValueOnce({
      dimensions: 768,
      vectorCount: 83,
      metric: 'cosine',
      processedUpToDatetime: '2024-07-22T18:25:44.442097Z',
      processedUpToMutation: '0000aaaa-11bb-22cc-33dd-444444eeeeee',
    })
    .mockResolvedValueOnce({
      dimensions: 1536,
      vectorCount: 1,
      processedUpToDatetime: 0,
      processedUpToMutation: Number.MAX_SAFE_INTEGER,
    })
    .mockResolvedValueOnce({ dimensions: 1537, vectorCount: 2 })
    .mockRejectedValueOnce(new Error('index unavailable'))
  const bindings = { INDEX: { describe: describeIndex } }
  const get = () => worker.fetch(new Request(path), bindings)
  expect((await worker.fetch(new Request(path, { method: 'POST' }), bindings)).status).toBe(405)
  expect(await (await worker.fetch(new Request(path), {})).text()).toBe('missing INDEX binding')
  expect(describeIndex).not.toHaveBeenCalled()
  expect(await (await get()).json()).toEqual({
    dimensions: 768,
    vector_count: 0,
    metric: null,
    processed_up_to_datetime: null,
    processed_up_to_mutation: null,
  })
  expect(await (await get()).json()).toEqual({
    dimensions: 768,
    vector_count: 83,
    metric: 'cosine',
    processed_up_to_datetime: '2024-07-22T18:25:44.442097Z',
    processed_up_to_mutation: '0000aaaa-11bb-22cc-33dd-444444eeeeee',
  })
  expect(await (await get()).json()).toEqual({
    dimensions: 1536,
    vector_count: 1,
    metric: null,
    processed_up_to_datetime: '0',
    processed_up_to_mutation: String(Number.MAX_SAFE_INTEGER),
  })
  expect((await get()).status).toBe(500)
  expect((await get()).status).toBe(500)
  expect(describeIndex).toHaveBeenCalledTimes(5)
  expect(describeIndex).toHaveBeenCalledWith()
})

it('round-trips Vectorize V2 through Wasm with an invocation-local binding', async () => {
  const vector = {
    id: 'a',
    namespace: 'books',
    values: [0.125, -1.25],
    metadata: { label: 'science' },
  }
  const match = { ...vector, score: 0.875 }
  const result = { count: 1, matches: [match] }
  const index = {
    insert: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'insert' }),
    upsert: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'upsert' }),
    getByIds: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue([{ ...vector, values: new Float32Array(vector.values) }]),
    deleteByIds: vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue({ mutationId: 'delete' }),
    query: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(result),
    queryById: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(result),
  }
  const post = (
    path: string,
    body: unknown,
    bindings: Record<string, unknown> = { INDEX: index },
  ) =>
    worker.fetch(
      new Request(`https://app/vectors/${path}`, { method: 'POST', body: JSON.stringify(body) }),
      bindings,
    )
  expect(await (await post('get', ['a'], {})).text()).toBe('missing INDEX binding')
  expect((await post('insert', [vector, { ...vector, id: '' }])).status).toBe(400)
  expect(index.insert).not.toHaveBeenCalled()
  await Promise.all(
    (['insert', 'upsert'] as const).map(async (op) => {
      expect(await (await post(op, [vector])).json()).toEqual({ mutation_id: op })
      expect(index[op]).toHaveBeenCalledWith([vector])
      const bare = { id: 'b', values: vector.values }
      const withMetadata = { ...bare, id: 'c', metadata: vector.metadata }
      expect((await post(op, [bare, withMetadata])).status).toBe(200)
      expect(index[op]).toHaveBeenLastCalledWith([bare, withMetadata])
    }),
  )
  expect(await (await post('get', ['a'])).json()).toEqual([vector])
  expect(index.getByIds).toHaveBeenCalledWith(['a'])
  index.getByIds.mockResolvedValueOnce([{ id: 'a', values: vector.values }])
  expect(await (await post('get', ['a'])).json()).toEqual([
    { id: 'a', values: vector.values, namespace: null, metadata: null },
  ])
  const second = { ...vector, id: 'b' }
  index.getByIds
    .mockResolvedValueOnce([second, vector])
    .mockResolvedValueOnce([second])
    .mockResolvedValueOnce([vector, vector])
    .mockResolvedValueOnce([])
  expect(await (await post('get', ['a', 'missing', 'b'])).json()).toEqual([second, vector])
  expect((await post('get', ['a'])).status).toBe(500)
  expect((await post('get', ['a', 'b'])).status).toBe(500)
  expect(await (await post('get', ['missing'])).json()).toEqual([])
  const options = {
    namespace: 'books',
    filter: vector.metadata,
    topK: 5,
    returnMetadata: 'all',
    returnValues: true,
  }
  await Promise.all(
    ['namespace=x&%6Eamespace=y', 'namespace=%FF', 'label=x&l%61bel=y', 'label=%zz'].map(
      async (params) => {
        expect((await post('query?' + params, vector.values)).status).toBe(400)
        expect((await post('query-by-id?' + params, 'a')).status).toBe(400)
      },
    ),
  )
  expect(index.query).not.toHaveBeenCalled()
  expect(index.queryById).not.toHaveBeenCalled()
  const defaults = { topK: 5, returnMetadata: 'all', returnValues: true }
  expect(await (await post('query', vector.values)).json()).toEqual(result)
  expect(index.query).toHaveBeenCalledExactlyOnceWith(vector.values, defaults)
  expect(await (await post('query-by-id', vector.id)).json()).toEqual(result)
  expect(index.queryById).toHaveBeenCalledExactlyOnceWith(vector.id, defaults)
  const params = '?namespace=b%6Foks&l%61bel=scien%63e'
  expect(await (await post(`query${params}`, vector.values)).json()).toEqual(result)
  expect(index.query).toHaveBeenCalledWith(vector.values, options)
  expect(await (await post(`query-by-id${params}`, 'a')).json()).toEqual(result)
  expect(index.queryById).toHaveBeenCalledWith('a', options)
  const filters = [
    { namespace: 'books+茶', label: '語 & 文' },
    { namespace: 'a+b', label: '茶&%' },
  ]
  await Promise.all(
    filters.map(async (filter) => {
      const query = new URLSearchParams(filter)
      const run = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({
        count: 1,
        matches: [{ ...match, namespace: filter.namespace }],
      })
      expect((await post(`query?${query}`, vector.values, { INDEX: { query: run } })).status).toBe(
        200,
      )
      expect(run).toHaveBeenCalledWith(vector.values, {
        ...options,
        namespace: filter.namespace,
        filter: { label: filter.label },
      })
    }),
  )
  expect((await post('query?namespace=other', vector.values)).status).toBe(500)
  index.queryById.mockResolvedValueOnce({
    count: 2,
    matches: [match, { ...match, id: 'b', values: [1] }],
  })
  expect((await post('query-by-id', vector.id)).status).toBe(500)
  expect(await (await post('delete', ['a'])).json()).toEqual({ mutation_id: 'delete' })
  expect(index.deleteByIds).toHaveBeenCalledWith(['a'])
})

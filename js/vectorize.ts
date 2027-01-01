import { decodeWireText } from './abi.ts'
import { binding, encodePlainJson, isRecord, json, type Invocation } from './invocation.ts'

type Fields = Record<string, unknown>
interface Vector {
  id: string
  values: number[]
  namespace?: string
  metadata?: Fields
}
interface QueryOptions {
  topK: number
  returnValues: boolean
  returnMetadata: 'none' | 'indexed' | 'all'
  namespace?: string
  filter?: Fields
}
interface Vectorize {
  insert(vectors: Vector[]): Promise<unknown>
  upsert(vectors: Vector[]): Promise<unknown>
  getByIds(ids: string[]): Promise<unknown>
  deleteByIds(ids: string[]): Promise<unknown>
  query(values: number[], options: QueryOptions): Promise<unknown>
  queryById(id: string, options: QueryOptions): Promise<unknown>
}

function isVectorize(value: unknown): value is Vectorize {
  return (
    isRecord(value) &&
    ['insert', 'upsert', 'getByIds', 'deleteByIds', 'query', 'queryById'].every(
      (method) => typeof value[method] === 'function',
    )
  )
}

function object(value: unknown): value is Fields {
  return isRecord(value) && !Array.isArray(value)
}

function invalid(field: string): never {
  throw new TypeError(`Invalid Vectorize ${field}`)
}

const encoder = new TextEncoder()
function name(value: unknown, field: 'id' | 'namespace'): string {
  if (typeof value !== 'string' || (field === 'id' && !value) || encoder.encode(value).length > 64)
    invalid(field)
  return value
}

function values(value: unknown): number[] {
  if (
    !(Array.isArray(value) || value instanceof Float32Array || value instanceof Float64Array) ||
    !value.length ||
    value.length > 1536
  )
    invalid('dimensions')
  return Array.from(value, (n: unknown) => {
    if (typeof n !== 'number' || !Number.isFinite(Math.fround(n))) invalid('value')
    return n
  })
}

function scalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    Number.isFinite(value) ||
    typeof value === 'boolean' ||
    value === null
  )
}

function condition(value: unknown): boolean {
  if (scalar(value)) return true
  if (!object(value)) return false
  const ops = Object.entries(value)
  if (ops.length === 1) {
    const [[op, operand]] = ops
    if (op === '$eq' || op === '$ne') return scalar(operand)
    if (op === '$in' || op === '$nin') return Array.isArray(operand) && operand.every(scalar)
  }
  if (!ops.length || ops.length > 2) return false
  const bounds = new Set<string>()
  for (const [op, operand] of ops) {
    if (
      !['$lt', '$lte', '$gt', '$gte'].includes(op) ||
      !(typeof operand === 'string' || Number.isFinite(operand))
    )
      return false
    bounds.add(op.slice(0, 3))
  }
  return bounds.size === ops.length
}

function validKey(key: string): boolean {
  return key.length > 0 && !key.startsWith('$') && !key.includes('"') && !key.includes('.')
}

function metadataValue(value: unknown): boolean {
  return (
    (value !== null && scalar(value)) ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  )
}

function vectorFields(value: Fields) {
  const fields: Omit<Vector, 'values'> = { id: name(value.id, 'id') }
  if (value.namespace !== null && value.namespace !== undefined)
    fields.namespace = name(value.namespace, 'namespace')
  const data = value.metadata
  if (data !== null && data !== undefined) {
    if (!object(data) || encodePlainJson(data).length > 10240) invalid('metadata')
    for (const [key, item] of Object.entries(data)) {
      if (
        !validKey(key) ||
        !(
          metadataValue(item) ||
          (object(item) && Object.entries(item).every(([k, v]) => validKey(k) && metadataValue(v)))
        )
      )
        invalid('metadata')
    }
    fields.metadata = data
  }
  return fields
}

function vector(value: unknown): Vector {
  if (!object(value)) invalid('vector')
  return { ...vectorFields(value), values: values(value.values) }
}

function queryOptions(args: Fields): QueryOptions {
  const { top_k: topK, return_values: returnValues, return_metadata: returnMetadata, filter } = args
  if (
    typeof returnValues !== 'boolean' ||
    (returnMetadata !== 'none' && returnMetadata !== 'indexed' && returnMetadata !== 'all')
  )
    invalid('query options')
  const limit = returnValues || returnMetadata === 'all' ? 50 : 100
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > limit)
    invalid('topK')
  const options: QueryOptions = { topK, returnValues, returnMetadata }
  if (args.namespace !== null && args.namespace !== undefined)
    options.namespace = name(args.namespace, 'namespace')
  if (filter !== null && filter !== undefined) {
    if (!object(filter) || !Object.keys(filter).length || encodePlainJson(filter).length >= 2048)
      invalid('filter')
    for (const [key, value] of Object.entries(filter)) {
      if (
        Array.from(key).length > 512 ||
        key.includes('|') ||
        !key.split('.').every(validKey) ||
        !condition(value)
      )
        invalid('filter')
    }
    options.filter = filter
  }
  return options
}

function canDescribe(value: unknown): value is { describe(): Promise<unknown> } {
  return isRecord(value) && typeof value.describe === 'function'
}

function progress(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return invalid('progress')
}

function indexInfo(value: unknown) {
  if (!object(value)) invalid('index info')
  const { dimensions, vectorCount, metric, processedUpToDatetime, processedUpToMutation } = value
  if (
    typeof dimensions !== 'number' ||
    !Number.isInteger(dimensions) ||
    dimensions < 1 ||
    dimensions > 1536 ||
    typeof vectorCount !== 'number' ||
    !Number.isSafeInteger(vectorCount) ||
    vectorCount < 0 ||
    (metric !== undefined && metric !== null && typeof metric !== 'string')
  )
    invalid('index info')
  return json({
    dimensions,
    vector_count: vectorCount,
    metric: metric ?? null,
    processed_up_to_datetime: progress(processedUpToDatetime),
    processed_up_to_mutation: progress(processedUpToMutation),
  })
}

function mutation(value: unknown): Uint8Array {
  if (!object(value) || typeof value.mutationId !== 'string' || !value.mutationId)
    invalid('mutation')
  return json({ mutation_id: value.mutationId })
}

function matches(value: unknown, limit: number, dimensions?: number): Uint8Array {
  if (
    !object(value) ||
    !Array.isArray(value.matches) ||
    value.count !== value.matches.length ||
    value.matches.length > limit
  )
    invalid('matches')
  return json({
    count: value.count,
    matches: Array.from(value.matches, (item: unknown) => {
      if (!object(item) || !Number.isFinite(item.score)) invalid('match')
      const coordinates =
        item.values === null || item.values === undefined ? null : values(item.values)
      if (coordinates) {
        dimensions ??= coordinates.length
        if (coordinates.length !== dimensions) invalid('dimensions')
      }
      return {
        ...vectorFields(item),
        score: item.score,
        values: coordinates,
      }
    }),
  })
}

export async function runVectorizeCall(
  op: string,
  args: Fields,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  const index = binding(ctx.env, args.binding)
  if (op === 'vectorize.describe') {
    if (!canDescribe(index)) invalid('binding')
    if (body.byteLength) invalid('describe body')
    return indexInfo(await index.describe())
  }
  if (!isVectorize(index)) invalid('binding')
  const payload: unknown = JSON.parse(decodeWireText(body))
  switch (op) {
    case 'vectorize.insert':
    case 'vectorize.upsert': {
      if (!Array.isArray(payload) || !payload.length || payload.length > 1000) invalid('batch')
      const vectors = payload.map(vector)
      if (vectors.some((v) => v.values.length !== vectors[0].values.length)) invalid('dimensions')
      return mutation(
        op === 'vectorize.insert' ? await index.insert(vectors) : await index.upsert(vectors),
      )
    }
    case 'vectorize.get_by_ids':
    case 'vectorize.delete_by_ids': {
      if (!Array.isArray(payload) || !payload.length) invalid('ids')
      const ids = payload.map((id) => name(id, 'id'))
      if (op === 'vectorize.delete_by_ids') return mutation(await index.deleteByIds(ids))
      const requested = new Map<string, number>()
      for (const id of ids) requested.set(id, (requested.get(id) ?? 0) + 1)
      const result = await index.getByIds(ids)
      if (!Array.isArray(result)) invalid('vectors')
      let dimensions: number | undefined
      return json(
        Array.from(result, (item: unknown) => {
          const entry = vector(item)
          const remaining = requested.get(entry.id)
          if (!remaining) invalid('id')
          requested.set(entry.id, remaining - 1)
          dimensions ??= entry.values.length
          if (entry.values.length !== dimensions) invalid('dimensions')
          return entry
        }),
      )
    }
    case 'vectorize.query':
    case 'vectorize.query_by_id': {
      const options = queryOptions(args)
      const { topK } = options
      if (op === 'vectorize.query_by_id')
        return matches(await index.queryById(name(payload, 'id'), options), topK)
      const coordinates = values(payload)
      const dimensions = coordinates.length
      return matches(await index.query(coordinates, options), topK, dimensions)
    }
    default:
      throw new Error('Unknown Vectorize operation')
  }
}

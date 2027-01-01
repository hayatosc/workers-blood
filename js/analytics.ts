import {
  binding,
  decodePlainJson,
  encodePlainJson,
  isRecord,
  json,
  type Invocation,
} from './invocation.ts'

export const ANALYTICS_MAX_COLUMNS = 20
export const ANALYTICS_MAX_INDEX_BYTES = 96
export const ANALYTICS_MAX_BLOB_BYTES = 16384
export const ANALYTICS_MAX_WRITES = 250
export const PIPELINE_MAX_BYTES = 5000000

const encoder = new TextEncoder()

type Field = string | ArrayBuffer

function isDataset(value: unknown): value is {
  writeDataPoint(point: { blobs: (Field | null)[]; indexes: Field[]; doubles: number[] }): void
} {
  return isRecord(value) && typeof value.writeDataPoint === 'function'
}

function isAnalyticsSql(
  value: unknown,
): value is { query(options: { query: string; params: unknown }): Promise<unknown> } {
  return isRecord(value) && typeof value.query === 'function'
}

function validParam(value: unknown) {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)))
  )
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export async function runAnalyticsCall(
  op: string,
  args: Record<string, unknown>,
  ctx: Invocation,
  body?: Uint8Array,
): Promise<Uint8Array> {
  const target = binding(ctx.env, args.binding)
  if (op === 'analytics.write' || op === 'analytics.writeBytes') {
    const point = args.point
    if (!isDataset(target) || !isRecord(point))
      throw new TypeError('Invalid Analytics Engine dataset or point')
    const { index, blobs, doubles } = point
    if (
      !Array.isArray(blobs) ||
      blobs.length > ANALYTICS_MAX_COLUMNS ||
      !Array.isArray(doubles) ||
      doubles.length > ANALYTICS_MAX_COLUMNS
    )
      throw new TypeError('Invalid Analytics Engine columns')
    const binary = op === 'analytics.writeBytes'
    if (binary ? !body : body?.length) throw new TypeError('Invalid Analytics Engine body')
    let offset = 0
    const field = (value: unknown, limit: number, label: string): Field => {
      if (binary && body) {
        if (!count(value) || value > limit || value > body.length - offset)
          throw new TypeError(`Invalid Analytics Engine ${label}`)
        const start = offset
        offset += value
        return new Uint8Array(body.subarray(start, offset)).buffer
      }
      if (typeof value !== 'string') throw new TypeError(`Invalid Analytics Engine ${label}`)
      const size = encoder.encode(value).length
      if (size > limit) throw new TypeError(`Invalid Analytics Engine ${label}`)
      offset += size
      return value
    }
    const indexes = index === null ? [] : [field(index, ANALYTICS_MAX_INDEX_BYTES, 'index')]
    const end = offset + ANALYTICS_MAX_BLOB_BYTES
    const values = blobs.map((v: unknown) =>
      v === null ? null : field(v, end - offset, 'blob payload'),
    )
    if (binary && body?.length !== offset) throw new TypeError('Invalid Analytics Engine body')
    const numbers = doubles.map((value: unknown) => {
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw new TypeError('Invalid Analytics Engine double')
      return value
    })
    if (ctx.analyticsWrites >= ANALYTICS_MAX_WRITES)
      throw new Error('Analytics Engine write limit exceeded')
    ctx.analyticsWrites++
    target.writeDataPoint({
      blobs: values,
      indexes,
      doubles: numbers,
    })
    return new Uint8Array()
  }
  const { query, params } = args
  if (
    op !== 'analytics.query' ||
    !isAnalyticsSql(target) ||
    typeof query !== 'string' ||
    !query.trim() ||
    !isRecord(params) ||
    !Object.values(params).every(validParam)
  )
    throw new TypeError('Invalid Analytics SQL request')
  let result: unknown
  try {
    result = await target.query({ query, params })
  } catch (error) {
    return json({ result: null, retryable: isRecord(error) && error.retryable === true })
  }
  if (
    !isRecord(result) ||
    !Array.isArray(result.data) ||
    !result.data.every((row: unknown) => isRecord(row) && !Array.isArray(row)) ||
    result.rows !== result.data.length ||
    !isRecord(result.statistics)
  )
    throw new TypeError('Invalid Analytics SQL response')
  const { elapsed_ms, rows_read, bytes_read } = result.statistics
  if (
    typeof elapsed_ms !== 'number' ||
    !Number.isFinite(elapsed_ms) ||
    elapsed_ms < 0 ||
    !count(rows_read) ||
    !count(bytes_read)
  )
    throw new TypeError('Invalid Analytics SQL statistics')
  return encodePlainJson({ result, retryable: false })
}

function isPipeline(value: unknown): value is { send(records: unknown[]): Promise<void> } {
  return isRecord(value) && typeof value.send === 'function'
}

export async function sendPipeline(
  ctx: Invocation,
  name: unknown,
  body: Uint8Array,
): Promise<Uint8Array> {
  if (body.byteLength > PIPELINE_MAX_BYTES) throw new RangeError('Pipeline batch too large')
  const records = decodePlainJson(body)
  if (!Array.isArray(records) || !records.every((item) => isRecord(item) && !Array.isArray(item)))
    throw new TypeError('Expected Pipeline records')
  if (records.length) {
    const stream = binding(ctx.env, name)
    if (!isPipeline(stream)) throw new TypeError('Invalid Pipeline binding')
    await stream.send(records)
  }
  return new Uint8Array()
}

import { binding, isRecord, json, type Invocation } from './invocation.ts'

const encoder = new TextEncoder()

function isDataset(value: unknown): value is {
  writeDataPoint(point: { blobs: (string | null)[]; indexes: string[]; doubles: number[] }): void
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
): Promise<Uint8Array> {
  const target = binding(ctx.env, args.binding)
  if (op === 'analytics.write') {
    const point = args.point
    if (!isDataset(target) || !isRecord(point))
      throw new TypeError('Invalid Analytics Engine dataset or point')
    const { index, blobs, doubles } = point
    if (index !== null && (typeof index !== 'string' || encoder.encode(index).length > 96))
      throw new TypeError('Invalid Analytics Engine index')
    if (
      !Array.isArray(blobs) ||
      blobs.length > 20 ||
      !Array.isArray(doubles) ||
      doubles.length > 20
    )
      throw new TypeError('Invalid Analytics Engine columns')
    let total = 0
    const strings = blobs.map((blob: unknown) => {
      if (blob === null) return null
      if (typeof blob !== 'string') throw new TypeError('Invalid Analytics Engine blob')
      total += encoder.encode(blob).length
      return blob
    })
    if (total > 16384) throw new TypeError('Analytics Engine payload too large')
    const numbers = doubles.map((value: unknown) => {
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw new TypeError('Invalid Analytics Engine double')
      return value
    })
    if (ctx.analyticsWrites >= 250) throw new Error('Analytics Engine write limit exceeded')
    ctx.analyticsWrites++
    target.writeDataPoint({
      blobs: strings,
      indexes: index === null ? [] : [index],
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
    !result.data.every(isRecord) ||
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
  return json({ result, retryable: false })
}

import { WireWriter } from './abi.ts'
import { binding, cancelUnused, isRecord, json, plainJson, type Invocation } from './invocation.ts'

const KV_BULK_MAX_KEYS = 100
const KV_BULK_MAX_BYTES = 25 * 1024 * 1024
const KV_METADATA_MAX_BYTES = 1024
const encoder = new TextEncoder()

interface KvNamespace {
  getWithMetadata?(
    key: string,
    options: { type: 'stream'; cacheTtl?: number },
  ): Promise<{
    value: ReadableStream<Uint8Array> | null
    metadata: unknown
    cacheStatus?: string | null
  }>
  getWithMetadata?(
    key: string | string[],
    options: { type: 'text'; cacheTtl?: number },
  ): Promise<unknown>
  get(key: string, options: { type: 'text'; cacheTtl?: number }): Promise<string | null>
  get(keys: string[], options: { type: 'text'; cacheTtl?: number }): Promise<unknown>
  get(
    key: string,
    options: { type: 'stream'; cacheTtl?: number },
  ): Promise<ReadableStream<Uint8Array> | null>
  put(
    key: string,
    value: Uint8Array,
    options: { expiration?: number; expirationTtl?: number; metadata?: unknown },
  ): Promise<void>
  list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<unknown>
  delete(key: string): Promise<void>
}

function isKvNamespace(value: unknown): value is KvNamespace {
  return (
    isRecord(value) &&
    ['get', 'put', 'list', 'delete'].every((method) => typeof value[method] === 'function')
  )
}

// Blood uses zero for unset numeric options. Never forward them as explicit zeroes.
function numberOption(value: unknown, name: string): number | undefined {
  if (value === undefined || value === 0) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid KV ${name}`)
  }
  return value
}

function cacheOptions(args: Record<string, unknown>) {
  const cacheTtl = numberOption(args.cache_ttl, 'cacheTtl')
  if (cacheTtl && cacheTtl < 30) throw new TypeError('Invalid KV cacheTtl')
  return cacheTtl ? { cacheTtl } : {}
}

function kvKey(key: unknown): string {
  if (
    typeof key !== 'string' ||
    !key ||
    key === '.' ||
    key === '..' ||
    encoder.encode(key).length > 512
  ) {
    throw new TypeError('Invalid KV key')
  }
  return key
}

function metadataOptions(encoded: unknown) {
  if (encoded === undefined) return {}
  if (typeof encoded !== 'string') throw new TypeError('Invalid KV metadata')
  const metadata = plainJson(JSON.parse(encoded))
  if (json(metadata).length > KV_METADATA_MAX_BYTES) throw new TypeError('KV metadata too large')
  return { metadata }
}

function textResult(value: unknown) {
  if (value !== null && typeof value !== 'string') throw new TypeError('Invalid KV text')
  return value
}

const cacheStatuses = new Set([
  'hit',
  'miss',
  'expired',
  'stale',
  'bypass',
  'revalidated',
  'updating',
  'dynamic',
])

function cacheStatus(raw: unknown) {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== 'string') throw new TypeError('Invalid KV cache status')
  const status = raw.toLowerCase()
  return cacheStatuses.has(status) ? status : 'unknown'
}

function metadataResult(entry: unknown) {
  if (
    !isRecord(entry) ||
    (entry.value !== null && typeof entry.value !== 'string') ||
    entry.metadata === undefined ||
    (entry.value === null && entry.metadata !== null)
  ) {
    throw new TypeError('Invalid KV metadata result')
  }
  return {
    value: entry.value,
    tag: {
      metadata: plainJson(entry.metadata),
      cache_status: cacheStatus(entry.cacheStatus),
      ...(entry.value === null && { missing: true }),
    },
  }
}

function bulkMetadataResult(entry: unknown) {
  return entry === null
    ? { value: null, tag: { metadata: null, missing: true } }
    : metadataResult(entry)
}

function textSize(value: string, scratch = new Uint8Array(Math.min(16 * 1024, value.length * 3))) {
  let size = 0
  let offset = 0
  while (offset < value.length) {
    const { read, written } = encoder.encodeInto(value.slice(offset), scratch)
    size += written
    offset += read
  }
  return size
}

function singleResult(value: string | null, metadata?: unknown) {
  if (value === null) return new Uint8Array()
  const size = textSize(value)
  const tag = metadata === undefined ? undefined : json(metadata)
  const bytes = new Uint8Array(size + (tag?.length ?? 0) + 4)
  encoder.encodeInto(value, bytes)
  if (tag) bytes.set(tag, size)
  new DataView(bytes.buffer).setUint32(bytes.length - 4, size, true)
  return bytes
}

function bulkResult(keys: string[], entries: Map<unknown, unknown>, includeMetadata: boolean) {
  const scratch = new Uint8Array(16 * 1024)
  const values: (string | null)[] = []
  const metadata: unknown[] = []
  let size = 0
  let overhead = 4 + keys.length
  for (const key of keys) {
    const entry = entries.get(key)
    const row = includeMetadata ? bulkMetadataResult(entry) : undefined
    const value = row ? row.value : textResult(entry)
    if (value !== null) {
      size += textSize(value, scratch)
      if (size > KV_BULK_MAX_BYTES) {
        const error = new WireWriter(4)
        error.writeU32(size)
        return error.finish()
      }
      overhead += 4
    }
    values.push(value)
    if (row) metadata.push(row.tag)
  }
  const tags = includeMetadata ? json(metadata) : undefined
  const result = new WireWriter(overhead + size + (tags?.length ?? 0))
  result.writeU32(size)
  for (const value of values) {
    result.writeU8(value === null ? 0 : 1)
    if (value !== null) result.writeStr(value)
  }
  if (tags) result.appendBytes(tags)
  return result.finish()
}

function listKey(key: unknown, includeMetadata: boolean) {
  if (!isRecord(key)) throw new TypeError('Invalid KV list key')
  return {
    name: kvKey(key.name),
    expiration: numberOption(key.expiration, 'expiration') ?? 0,
    ...(includeMetadata && { metadata: plainJson(key.metadata ?? null) }),
  }
}

export async function runKvCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  const ns = binding(ctx.env, args.binding)
  if (!isKvNamespace(ns)) throw new TypeError('Invalid KV namespace')
  if (op === 'kv.check') return json(true)
  if (op === 'kv.list' || op === 'kv.list_metadata') {
    const { prefix = '', cursor = '' } = args
    const limit = numberOption(args.limit, 'limit')
    if (typeof prefix !== 'string' || typeof cursor !== 'string' || (limit && limit > 1000)) {
      throw new TypeError('Invalid KV list options')
    }
    const page: unknown = await ns.list({
      ...(prefix && { prefix }),
      ...(cursor && { cursor }),
      ...(limit && { limit }),
    })
    if (
      !isRecord(page) ||
      !Array.isArray(page.keys) ||
      typeof page.list_complete !== 'boolean' ||
      (page.cursor !== undefined && typeof page.cursor !== 'string') ||
      (!page.list_complete && (!page.cursor || page.cursor === cursor))
    ) {
      throw new TypeError('Invalid KV list result')
    }
    return json({
      keys: page.keys.map((key: unknown) => listKey(key, op === 'kv.list_metadata')),
      list_complete: page.list_complete,
      cursor: page.cursor ?? '',
      cache_status: cacheStatus(page.cacheStatus),
    })
  }

  if (op === 'kv.stream_metadata') {
    if (typeof ns.getWithMetadata !== 'function') throw new TypeError('Invalid KV namespace')
    const entry = await ns.getWithMetadata(kvKey(args.key), {
      type: 'stream',
      ...cacheOptions(args),
    })
    if (!isRecord(entry)) throw new TypeError('Invalid KV metadata result')
    const { value, metadata } = entry
    if (value === null && metadata === null) return json(null)
    if (!(value instanceof ReadableStream)) throw new TypeError('Invalid KV stream')
    try {
      const encoded = JSON.stringify(plainJson(metadata))
      const status = cacheStatus(entry.cacheStatus)
      return json({ value: ctx.streams.add(value), metadata_json: encoded, cache_status: status })
    } catch (error) {
      void cancelUnused(value)
      throw error
    }
  }

  if (op === 'kv.metadata' || op === 'kv.bulk_metadata' || op === 'kv.bulk_text') {
    const options = { type: 'text' as const, ...cacheOptions(args) }
    if (op === 'kv.metadata') {
      if (typeof ns.getWithMetadata !== 'function') throw new TypeError('Invalid KV namespace')
      const { value, tag } = metadataResult(await ns.getWithMetadata(kvKey(args.key), options))
      if (value === null && tag.cache_status === undefined) return new Uint8Array()
      return singleResult(value ?? '', tag)
    }
    if (!Array.isArray(args.keys) || args.keys.length > KV_BULK_MAX_KEYS) {
      throw new TypeError('Invalid KV bulk keys')
    }
    const keys = args.keys.map(kvKey)
    if (!keys.length) return bulkResult(keys, new Map(), op === 'kv.bulk_metadata')
    const entries: unknown =
      op === 'kv.bulk_text'
        ? await ns.get(keys, options)
        : await ns.getWithMetadata?.(keys, options)
    if (!(entries instanceof Map)) throw new TypeError('Invalid KV bulk result')
    return bulkResult(keys, entries, op === 'kv.bulk_metadata')
  }

  const key = kvKey(args.key)
  switch (op) {
    case 'kv.text':
    case 'kv.get': {
      const options = cacheOptions(args)
      if (op === 'kv.text') {
        const text = await ns.get(key, { type: 'text', ...options })
        return singleResult(textResult(text))
      }
      const value = await ns.get(key, { type: 'stream', ...options })
      if (value === null) return json(null)
      if (!(value instanceof ReadableStream)) throw new TypeError('Invalid KV stream')
      return json(ctx.streams.add(value))
    }
    case 'kv.put': {
      const expiration = numberOption(args.expiration, 'expiration')
      const expirationTtl = numberOption(args.expiration_ttl, 'expirationTtl')
      if (expirationTtl && expirationTtl < 60) throw new TypeError('Invalid KV expirationTtl')
      if (expiration && !expirationTtl && expiration < Math.floor(Date.now() / 1000) + 60) {
        return json(false)
      }
      await ns.put(key, new Uint8Array(body), {
        ...metadataOptions(args.metadata_json),
        ...(expiration && { expiration }),
        ...(expirationTtl && { expirationTtl }),
      })
      return json(true)
    }
    case 'kv.delete':
      await ns.delete(key)
      return json(true)
    default:
      throw new TypeError(`Unknown KV operation: ${op}`)
  }
}

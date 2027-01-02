import { utf8ByteLength, WireWriter } from './abi.ts'
import {
  isStringArray,
  binding,
  cancelUnused,
  isBodyStream,
  isRecord,
  json,
  plainJson,
  type Invocation,
} from './invocation.ts'

const KV_MAX_BYTES = 25 * 1024 * 1024
const encoder = new TextEncoder()

interface KvNamespace {
  get(
    key: string,
    options: { type: 'arrayBuffer'; cacheTtl?: number },
  ): Promise<ArrayBuffer | Uint8Array | null | undefined>
  getWithMetadata?(
    key: string | string[],
    options: { type: 'text' | 'stream'; cacheTtl?: number },
  ): Promise<unknown>
  get(key: string | string[], options: { type: 'text'; cacheTtl?: number }): Promise<unknown>
  get(
    key: string,
    options: { type: 'stream'; cacheTtl?: number },
  ): Promise<ReadableStream<Uint8Array> | null>
  put(
    key: string,
    value: Uint8Array,
    options?: { expiration?: number; expirationTtl?: number; metadata?: unknown },
  ): Promise<void>
  list(options?: {
    prefix?: string
    limit?: number
    cursor?: string
  }): Promise<{ keys?: Array<{ name: string }> }>
  delete(key: string): Promise<void>
}

export function isKvNamespace(value: unknown): value is KvNamespace {
  return (
    isRecord(value) &&
    ['get', 'put', 'list', 'delete'].every((method) => typeof value[method] === 'function')
  )
}

function readOptions<T extends 'stream' | 'text' | 'arrayBuffer'>(type: T, cacheTtl: unknown) {
  if (cacheTtl === undefined) return { type }
  if (typeof cacheTtl !== 'number' || !cacheTtl) throw new TypeError('Invalid KV cacheTtl')
  return { type, cacheTtl }
}

function kvKey(key: unknown): string {
  if (typeof key !== 'string') throw new TypeError('Invalid KV key')
  return key
}

function textResult(value: unknown) {
  if (value !== null && typeof value !== 'string') throw new TypeError('Invalid KV text')
  return value
}

function cacheStatus(raw: unknown) {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== 'string') throw new TypeError('Invalid KV cache status')
  return raw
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

function singleResult(value: string | null, metadata?: unknown) {
  if (value === null) return new Uint8Array()
  const size = utf8ByteLength(value)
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
      size += utf8ByteLength(value, scratch)
      if (size > KV_MAX_BYTES) {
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
  if (!isRecord(key) || (key.expiration !== undefined && typeof key.expiration !== 'number'))
    throw new TypeError('Invalid KV list key')
  return {
    name: kvKey(key.name),
    expiration: key.expiration ?? 0,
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
  const { options = {}, cacheTtl } = args
  if (!isRecord(options)) throw new TypeError('Invalid KV options')
  if (op === 'kv.list' || op === 'kv.list_metadata') {
    const { prefix, cursor, limit } = options
    if (
      (prefix !== undefined && typeof prefix !== 'string') ||
      (cursor !== undefined && typeof cursor !== 'string') ||
      (limit !== undefined && typeof limit !== 'number')
    ) {
      throw new TypeError('Invalid KV list options')
    }
    const page: unknown = await ns.list(options)
    if (
      !isRecord(page) ||
      !Array.isArray(page.keys) ||
      typeof page.list_complete !== 'boolean' ||
      (page.cursor !== undefined && typeof page.cursor !== 'string')
    ) {
      throw new TypeError('Invalid KV list result')
    }
    return json({
      keys: page.keys.map((key: unknown) => listKey(key, op === 'kv.list_metadata')),
      list_complete: page.list_complete,
      cursor: page.cursor,
      cache_status: cacheStatus(page.cacheStatus),
    })
  }

  if (op === 'kv.stream_metadata') {
    if (typeof ns.getWithMetadata !== 'function') throw new TypeError('Invalid KV namespace')
    const entry = await ns.getWithMetadata(kvKey(args.key), readOptions('stream', cacheTtl))
    if (!isRecord(entry)) throw new TypeError('Invalid KV metadata result')
    const { value, metadata } = entry
    if (value === null && metadata === null) return new Uint8Array()
    if (!isBodyStream(value)) throw new TypeError('Invalid KV stream')
    try {
      const tag = json({
        metadata: plainJson(metadata),
        cache_status: cacheStatus(entry.cacheStatus),
      })
      const result = new WireWriter(4 + tag.length)
      result.writeU32(ctx.streams.add(value).id)
      result.appendBytes(tag)
      return result.finish()
    } catch (error) {
      void cancelUnused(value)
      throw error
    }
  }

  if (op === 'kv.metadata' || op === 'kv.bulk_metadata' || op === 'kv.bulk_text') {
    const textOptions = readOptions('text', cacheTtl)
    if (op === 'kv.metadata') {
      if (typeof ns.getWithMetadata !== 'function') throw new TypeError('Invalid KV namespace')
      const { value, tag } = metadataResult(await ns.getWithMetadata(kvKey(args.key), textOptions))
      if (value === null && tag.cache_status === undefined) return new Uint8Array()
      return singleResult(value ?? '', tag)
    }
    const { keys } = args
    if (!isStringArray(keys)) throw new TypeError('Invalid KV bulk keys')
    if (!keys.length) return bulkResult(keys, new Map(), op === 'kv.bulk_metadata')
    const entries: unknown =
      op === 'kv.bulk_text'
        ? await ns.get(keys, textOptions)
        : await ns.getWithMetadata?.(keys, textOptions)
    if (!(entries instanceof Map)) throw new TypeError('Invalid KV bulk result')
    return bulkResult(keys, entries, op === 'kv.bulk_metadata')
  }

  const key = kvKey(args.key)
  switch (op) {
    case 'kv.text':
    case 'kv.get': {
      if (op === 'kv.text') {
        const text = await ns.get(key, readOptions('text', cacheTtl))
        return singleResult(textResult(text))
      }
      const value = await ns.get(key, readOptions('stream', cacheTtl))
      if (value === null) return json(null)
      if (!isBodyStream(value)) throw new TypeError('Invalid KV stream')
      return json(ctx.streams.add(value))
    }
    case 'kv.value': {
      const value = await ns.get(key, readOptions('arrayBuffer', cacheTtl))
      if (value === null || value === undefined) return Uint8Array.of(0)
      const tagged = new Uint8Array(value.byteLength + 1)
      tagged.set(new Uint8Array(value))
      tagged[value.byteLength] = 1
      return tagged
    }
    case 'kv.put': {
      const { expiration, expirationTtl, metadata } = options
      if (
        (expiration !== undefined && typeof expiration !== 'number') ||
        (expirationTtl !== undefined && typeof expirationTtl !== 'number')
      )
        throw new TypeError('Invalid KV expiration')
      const value =
        args.stream === undefined
          ? new Uint8Array(body)
          : await ctx.streams.collect(args.stream, KV_MAX_BYTES)
      if (typeof value === 'number') return json(value)
      if (
        expiration !== undefined &&
        !expirationTtl &&
        expiration < Math.floor(Date.now() / 1000) + 60
      )
        return json(null)
      if (metadata !== undefined) plainJson(metadata)
      const size = value.byteLength
      await ns.put(key, value, options)
      return json(size)
    }
    case 'kv.delete':
      await ns.delete(key)
      return json(true)
    default:
      throw new TypeError(`Unknown KV operation: ${op}`)
  }
}

import { binding, isRecord, json, type Invocation } from './invocation.ts'

interface KvNamespace {
  get(key: string, options: { type: 'text'; cacheTtl?: number }): Promise<string | null>
  get(
    key: string,
    options: { type: 'stream'; cacheTtl?: number },
  ): Promise<ReadableStream<Uint8Array> | null>
  put(
    key: string,
    value: Uint8Array,
    options: { expiration?: number; expirationTtl?: number },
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

function listKey(key: unknown) {
  if (!isRecord(key) || typeof key.name !== 'string') throw new TypeError('Invalid KV list key')
  return { name: key.name, expiration: numberOption(key.expiration, 'expiration') ?? 0 }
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
  if (op === 'kv.list') {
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
      keys: page.keys.map(listKey),
      list_complete: page.list_complete,
      cursor: page.cursor ?? '',
    })
  }

  const { key } = args
  if (typeof key !== 'string') throw new TypeError('Invalid KV key')
  switch (op) {
    case 'kv.text':
    case 'kv.get': {
      const cacheTtl = numberOption(args.cache_ttl, 'cacheTtl')
      const options = cacheTtl ? { cacheTtl } : {}
      if (op === 'kv.text') {
        const text = await ns.get(key, { type: 'text', ...options })
        if (text !== null && typeof text !== 'string') throw new TypeError('Invalid KV text')
        return json(text)
      }
      const value = await ns.get(key, { type: 'stream', ...options })
      if (value === null) return json(null)
      if (!(value instanceof ReadableStream)) throw new TypeError('Invalid KV stream')
      return json(ctx.streams.add(value))
    }
    case 'kv.put': {
      const expiration = numberOption(args.expiration, 'expiration')
      const expirationTtl = numberOption(args.expiration_ttl, 'expirationTtl')
      await ns.put(key, body, {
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

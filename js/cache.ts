import { decodeRequest, decodeResponse, encodeResponse } from './abi.ts'
import { json, type Invocation } from './invocation.ts'

async function cacheFor(name: unknown): Promise<Cache> {
  // Workers extends the standard CacheStorage with a default cache.
  const storage: CacheStorage & { default?: Cache } = globalThis.caches
  if (typeof name === 'string') return storage.open(name)
  if (name !== null && name !== undefined) throw new TypeError('Invalid cache namespace')
  if (!storage?.default) throw new Error('Default cache unavailable')
  return storage.default
}

export async function runCacheCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'cache.put') {
    // The two consecutive WKB1 envelopes contain the request key and response.
    const split = args.request_len
    if (
      typeof split !== 'number' ||
      !Number.isSafeInteger(split) ||
      split <= 0 ||
      split >= body.length
    ) {
      throw new TypeError('Invalid cache request length')
    }
    const request = decodeRequest(body.subarray(0, split), 'strict')
    const stream = args.stream
    if (stream !== undefined && typeof stream !== 'number')
      throw new TypeError('Invalid cache stream')
    const response = decodeResponse(
      body.subarray(split),
      stream ? ctx.streams.take(stream) : undefined,
    )
    const cache = await cacheFor(args.name)
    await cache.put(request, response)
    return json(true)
  }
  if (op !== 'cache.match' && op !== 'cache.stream' && op !== 'cache.delete')
    throw new Error('Unknown cache operation')
  const { ignore_method: ignoreMethod = false } = args
  if (typeof ignoreMethod !== 'boolean') throw new TypeError('Invalid cache ignoreMethod')
  const request = decodeRequest(body, 'strict')
  const cache = await cacheFor(args.name)
  if (op === 'cache.delete') return json(await cache.delete(request, { ignoreMethod }))
  const response = await cache.match(request, { ignoreMethod })
  if (!response) return json(false)
  if (op === 'cache.stream')
    return encodeResponse(response, response.body ? ctx.streams.add(response.body).id : 0)
  return encodeResponse(response)
}

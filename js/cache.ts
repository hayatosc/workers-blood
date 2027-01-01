import { decodeRequest, decodeResponse, encodeResponse } from './abi.ts'
import { cancelUnused, json, type Invocation } from './invocation.ts'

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
  defer?: (start: () => Promise<unknown>) => number,
): Promise<Uint8Array> {
  if (op === 'cache.put' || op === 'cache.defer') {
    // The two consecutive WKB1 envelopes contain the request key and response.
    const { request_len: split, stream } = args
    if (
      stream !== undefined &&
      (typeof stream !== 'number' || !Number.isSafeInteger(stream) || stream < 0)
    )
      throw new TypeError('Invalid cache stream')
    const signal = stream && op === 'cache.defer' ? ctx.streams.signal(stream) : undefined
    let input = stream ? ctx.streams.take(stream) : undefined
    let client: ReadableStream<Uint8Array> | null = null
    try {
      if (
        typeof split !== 'number' ||
        !Number.isSafeInteger(split) ||
        split <= 0 ||
        split >= body.length
      ) {
        throw new TypeError('Invalid cache request length')
      }
      const request = decodeRequest(body.subarray(0, split), 'strict')
      const response = decodeResponse(body.subarray(split), input)
      if (input) input = response.body ?? input
      const cache = await cacheFor(args.name)
      if (op === 'cache.defer') {
        const copy = input ? response.clone() : response
        if (input) {
          client = response.body
          input = copy.body ?? undefined
          if (!client || !input) throw new TypeError('Missing cloned cache stream')
        }
        const registered = defer?.(async () => {
          try {
            await cache.put(request, copy)
          } catch (error) {
            await cancelUnused(copy.body)
            throw error
          }
        })
        if (registered !== 0) throw new Error('Cache write registration failed')
        return json(client ? ctx.streams.add(client, signal) : null)
      }
      await cache.put(request, response)
      return json(true)
    } catch (error) {
      await Promise.all([cancelUnused(input), cancelUnused(client)])
      throw error
    }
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

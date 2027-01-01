import {
  binding,
  cancelUnused,
  decodePlainJson,
  encodePlainJson,
  isRecord,
  json,
  type Invocation,
} from './invocation.ts'

interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: AiOptions): Promise<unknown>
}

function isAi(value: unknown): value is AiBinding {
  return isRecord(value) && typeof value.run === 'function'
}

function isAiStream(value: unknown): value is ReadableStream<Uint8Array> {
  return value instanceof ReadableStream
}

function aiOptions(options: unknown, raw: boolean) {
  const base = raw ? { returnRawResponse: true } : undefined
  if (options === undefined) return base
  if (!isRecord(options) || Array.isArray(options)) throw new TypeError('Invalid AI options')
  const { gateway } = options
  if (gateway === undefined) return base
  if (!isRecord(gateway)) throw new TypeError('Invalid AI gateway')
  const { id, skip_cache, cache_ttl, cache_key, collect_log, metadata } = gateway
  if (
    typeof id !== 'string' ||
    !id.trim() ||
    (skip_cache !== undefined && typeof skip_cache !== 'boolean') ||
    (cache_ttl !== undefined &&
      (typeof cache_ttl !== 'number' || !Number.isSafeInteger(cache_ttl) || cache_ttl < 0)) ||
    (cache_key !== undefined && typeof cache_key !== 'string') ||
    (collect_log !== undefined && typeof collect_log !== 'boolean') ||
    (metadata !== undefined &&
      (!isRecord(metadata) ||
        Array.isArray(metadata) ||
        Object.values(metadata).some((v) => typeof v !== 'string')))
  )
    throw new TypeError('Invalid AI gateway options')
  return {
    ...base,
    gateway: {
      id,
      ...(skip_cache !== undefined && { skipCache: skip_cache }),
      ...(cache_ttl !== undefined && { cacheTtl: cache_ttl }),
      ...(cache_key !== undefined && { cacheKey: cache_key }),
      ...(collect_log !== undefined && { collectLog: collect_log }),
      ...(metadata !== undefined && { metadata }),
    },
  }
}

type AiOptions = ReturnType<typeof aiOptions>

export async function runAiCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op !== 'ai.run' && op !== 'ai.stream' && op !== 'ai.binary' && op !== 'ai.raw') {
    throw new TypeError(`Unknown AI operation: ${op}`)
  }
  const ai = binding(ctx.env, args.binding)
  if (!isAi(ai)) throw new TypeError('Invalid AI binding')
  const { model } = args
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('Invalid AI model')
  const input = decodePlainJson(body)
  if (!isRecord(input) || Array.isArray(input)) throw new TypeError('Invalid AI input')
  if (
    input.stream !== undefined &&
    (typeof input.stream !== 'boolean' ||
      (op !== 'ai.raw' && input.stream !== (op === 'ai.stream')))
  ) {
    throw new TypeError('Invalid AI stream flag')
  }
  if (op === 'ai.stream') input.stream = true
  const options = aiOptions(args.options, op === 'ai.raw')
  const result = options ? await ai.run(model, input, options) : await ai.run(model, input)
  if (isAiStream(result)) {
    if ((op === 'ai.stream' || op === 'ai.binary') && !result.locked)
      return json(ctx.streams.add(result))
    await cancelUnused(result)
    throw new TypeError('Unexpected AI stream')
  }
  if (result instanceof ArrayBuffer || ArrayBuffer.isView(result)) {
    if (op !== 'ai.binary') throw new TypeError('Unexpected AI bytes')
    const bytes =
      result instanceof ArrayBuffer
        ? new Uint8Array(result)
        : new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    return json(ctx.streams.add(stream))
  }
  if (result instanceof Response) {
    if (op === 'ai.raw') return ctx.streams.encodeResponse(result)
    await cancelUnused(result.body)
    throw new TypeError('Invalid AI result')
  }
  if (op !== 'ai.run') throw new TypeError('Invalid AI result')
  return encodePlainJson(result)
}

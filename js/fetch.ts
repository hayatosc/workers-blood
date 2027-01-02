import { bodyBytes, decodeRequest, encodeResponse, readerChunks } from './abi.ts'
import {
  binding,
  cancelUnused,
  decodePlainJson,
  encodePlainJson,
  isRecord,
  json,
  MissingBinding,
  timeoutMs,
  type Invocation,
} from './invocation.ts'

const encoder = new TextEncoder()

function optionalUint32(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff)
  )
}

function dispatchOptions(value: unknown) {
  if (
    !isRecord(value) ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== 'limits' && key !== 'outbound')
  )
    throw new TypeError('Invalid dispatch options')
  const { limits, outbound } = value
  if (outbound !== undefined && (!isRecord(outbound) || Array.isArray(outbound)))
    throw new TypeError('Invalid outbound parameters')
  if (
    limits !== undefined &&
    (!isRecord(limits) ||
      Array.isArray(limits) ||
      !optionalUint32(limits.cpuMs) ||
      !optionalUint32(limits.subRequests) ||
      Object.keys(limits).some((key) => key !== 'cpuMs' && key !== 'subRequests'))
  )
    throw new TypeError('Invalid dispatch limits')
  return {
    ...(limits !== undefined && { limits }),
    ...(outbound !== undefined && { outbound }),
  }
}

function isDispatchNamespace(value: unknown): value is {
  get(
    script: string,
    args: Record<string, never>,
    options: ReturnType<typeof dispatchOptions>,
  ): unknown
} {
  return isRecord(value) && typeof value.get === 'function'
}

function isRateLimiter(
  value: unknown,
): value is { limit(args: { key: string; delta: number }): Promise<unknown> } {
  return isRecord(value) && typeof value.limit === 'function'
}

function isSecretBinding(value: unknown): value is { get(): Promise<unknown> } {
  return isRecord(value) && typeof value.get === 'function'
}

function isFetcher(value: unknown): value is Pick<typeof globalThis, 'fetch'> {
  return (
    (isRecord(value) || typeof value === 'function') &&
    'fetch' in value &&
    typeof value.fetch === 'function'
  )
}

function statusTtls(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) return false
  return Object.entries(value).every(([key, ttl]) => {
    const status = /^([1-5]\d\d)(?:-([1-5]\d\d))?$/.exec(key)
    return (
      status !== null &&
      (status[2] === undefined || status[1] <= status[2]) &&
      typeof ttl === 'number' &&
      Number.isInteger(ttl) &&
      ttl >= -0x80000000 &&
      ttl <= 0x7fffffff
    )
  })
}

function fetchCfProperties(cf: unknown) {
  if (!isRecord(cf) || Array.isArray(cf)) throw new TypeError('Invalid fetch properties')
  const { cacheEverything, cacheKey, cacheTags, cacheTtl, cacheTtlByStatus } = cf
  if (
    (cacheEverything !== undefined && typeof cacheEverything !== 'boolean') ||
    (cacheKey !== undefined && typeof cacheKey !== 'string') ||
    (cacheTags !== undefined &&
      (!Array.isArray(cacheTags) || !cacheTags.every((tag) => typeof tag === 'string'))) ||
    !optionalUint32(cacheTtl) ||
    (cacheTtlByStatus !== undefined && !statusTtls(cacheTtlByStatus)) ||
    Object.keys(cf).some(
      (key) =>
        !['cacheEverything', 'cacheKey', 'cacheTags', 'cacheTtl', 'cacheTtlByStatus'].includes(key),
    )
  )
    throw new TypeError('Invalid fetch properties')
  return cf
}

export function fetchRequestInit({ redirect, cache, cf }: Record<string, unknown>): RequestInit {
  if (redirect !== 'error' && redirect !== 'follow' && redirect !== 'manual')
    throw new TypeError('Invalid redirect')
  if (cache !== undefined && cache !== 'no-store' && cache !== 'no-cache')
    throw new TypeError('Invalid fetch cache mode')
  return {
    redirect: redirect === 'error' ? 'manual' : redirect,
    ...(cache !== undefined && { cache }),
    ...(cf !== undefined && { cf: fetchCfProperties(cf) }),
  }
}

export function fetchTarget(ctx: Invocation, id: unknown) {
  const target = id === 0 ? globalThis : ctx.value(id)
  if (!isFetcher(target)) throw new TypeError('Missing fetch method')
  return target
}

async function parseFormData(contentType: unknown, body: BodyInit) {
  if (typeof contentType !== 'string') throw new TypeError('Invalid form content type')
  const response = new Response(body, { headers: { 'Content-Type': contentType } })
  return response.formData().catch(() => null)
}

function formEntries(ctx: Invocation, form: FormData) {
  const entries = Array.from(form, ([name, value]) => ({
    name,
    value:
      typeof value === 'string'
        ? { kind: 'text', value }
        : {
            kind: 'file',
            filename: value.name,
            mime_type: value.type,
            size: value.size,
            body: ctx.streams.add(value.stream()),
          },
  }))
  return { entries }
}

type FormPart = string | { id: number; size: number }

function formLineBreaks(value: string) {
  return value.replace(/\r\n|\r|\n/g, '\r\n')
}

function formParameter(value: string) {
  return value.replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll('"', '%22')
}

function multipartBody(parts: FormPart[], files: Map<number, ReadableStream<Uint8Array>>) {
  let pos = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let stopped = false
  async function stop(reason: unknown) {
    stopped = true
    const current = reader
    const pending = Array.from(files.values(), cancelUnused)
    files.clear()
    if (current) {
      pending.push(current.cancel(reason).catch(() => undefined))
      current.releaseLock()
    }
    await Promise.all(pending)
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const part = parts[pos]
          if (typeof part === 'string') {
            pos++
            controller.enqueue(encoder.encode(part))
            if (pos === parts.length) controller.close()
            return
          }
          if (!reader) {
            const file = files.get(part.id)
            if (!file) throw new TypeError('Missing form stream')
            reader = file.getReader()
            files.delete(part.id)
          }
          for await (const chunk of readerChunks(reader)) {
            if (stopped) return
            if (!chunk.byteLength) continue
            if (chunk.byteLength > part.size) throw new TypeError('Oversized form file')
            part.size -= chunk.byteLength
            controller.enqueue(chunk)
            return
          }
          if (stopped) return
          reader.releaseLock()
          reader = undefined
          if (part.size !== 0) throw new TypeError('Short form file')
          pos++
          controller.enqueue(encoder.encode('\r\n'))
        } catch (error) {
          if (stopped) return
          controller.error(error)
          await stop(error)
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  )
}

function encodeForm(ctx: Invocation, form: unknown) {
  if (!isRecord(form) || !Array.isArray(form.entries)) throw new TypeError('Invalid form entries')
  const boundary = '----workers-blood-' + crypto.randomUUID()
  const parts: FormPart[] = []
  const ids = new Set<number>()
  const signals: AbortSignal[] = []
  for (const entry of form.entries) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !isRecord(entry.value))
      throw new TypeError('Invalid form field')
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="${formParameter(formLineBreaks(entry.name))}"`
    const item = entry.value
    if (item.kind === 'text' && typeof item.value === 'string') {
      parts.push(header + '\r\n\r\n' + formLineBreaks(item.value) + '\r\n')
      continue
    }
    const { filename, mime_type, size, body } = item
    if (
      item.kind !== 'file' ||
      typeof filename !== 'string' ||
      typeof mime_type !== 'string' ||
      /[^ -~]/.test(mime_type) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !isRecord(body) ||
      typeof body.id !== 'number' ||
      !Number.isSafeInteger(body.id) ||
      ids.has(body.id)
    )
      throw new TypeError('Invalid form file')
    const id = body.id
    ids.add(id)
    const signal = ctx.streams.signal(id)
    if (signal) signals.push(signal)
    const type = mime_type || 'application/octet-stream'
    parts.push(
      `${header}; filename="${formParameter(filename)}"\r\nContent-Type: ${type}\r\n\r\n`,
      { id, size },
    )
  }
  parts.push(`--${boundary}--\r\n`)
  const files = new Map<number, ReadableStream<Uint8Array>>()
  for (const id of ids) files.set(id, ctx.streams.take(id))
  return {
    input: multipartBody(parts, files),
    signal: signals.length ? AbortSignal.any(signals) : undefined,
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

async function readFormStream(ctx: Invocation, args: Record<string, unknown>) {
  const { id, limit, content_type } = args
  if (
    typeof id !== 'number' ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    typeof content_type !== 'string'
  )
    throw new TypeError('Invalid form stream')
  const reader = ctx.streams.take(id).getReader()
  let size = 0
  let failure: { cause: unknown } | undefined
  try {
    const bounded = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = await reader.read()
            if (chunk.done) {
              controller.close()
              return
            }
            size += chunk.value.byteLength
            if (size > limit) controller.error(new RangeError('Form too large'))
            else controller.enqueue(chunk.value)
          } catch (cause) {
            failure = { cause }
            controller.error(cause)
          }
        },
      },
      { highWaterMark: 0 },
    )
    const form = await parseFormData(content_type, bounded)
    if (failure) throw failure.cause
    if (size > limit) return json({ kind: 'tooLarge', size })
    return json(form && { kind: 'parsed', form: formEntries(ctx, form) })
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function requestSignal(ctx: Invocation) {
  if (!ctx.request?.signal) throw new MissingBinding('Missing incoming request signal')
  return ctx.request.signal
}

export function fetchCancellation(ctx: Invocation, args: Record<string, unknown>) {
  const timeout = timeoutMs(args.timeout_ms, 'fetch')
  const cancel = args.cancel_on_disconnect
  if (cancel !== undefined && typeof cancel !== 'boolean')
    throw new TypeError('Invalid disconnect option')
  const client = cancel ? requestSignal(ctx) : undefined
  client?.throwIfAborted()
  return { timeout, client }
}

export async function withFetchSignal(
  { timeout, client }: ReturnType<typeof fetchCancellation>,
  producer: AbortSignal | undefined,
  send: (signal: AbortSignal | undefined) => Promise<Uint8Array>,
) {
  if (!timeout && !client) return send(producer)
  const controller = timeout ? new AbortController() : undefined
  const signals = [client, producer, controller?.signal].filter((s) => s !== undefined)
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals)
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const stop = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  const timer = controller
    ? setTimeout(
        () => controller.abort(new DOMException('Fetch timed out', 'TimeoutError')),
        timeout,
      )
    : undefined
  try {
    return await Promise.race([send(signal), aborted.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

export async function runHonoCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const state = ctx.hono
  if (!state) throw new Error('Missing Hono context')
  const { context } = state
  if (op === 'hono.params') return json(context.req.param())
  if (op === 'hono.next') {
    const { next } = state
    if (!next || ctx.requestStream || ctx.upgrade || ctx.writer || ctx.responseBody)
      throw new Error('Invalid middleware delegation')
    state.next = undefined
    await next()
    if (!context.finalized) throw new Error('Hono context not finalized')
    state.delegated = true
    return encodeResponse(context.res, 0)
  }
  const { name } = args
  if (typeof name !== 'string') throw new TypeError('Invalid Hono key')
  if (op === 'hono.get') return encodePlainJson(context.get(name) ?? null)
  if (op === 'hono.set') context.set(name, decodePlainJson(body))
  else if (op === 'hono.header') {
    const { value, append } = args
    if ((value !== null && typeof value !== 'string') || typeof append !== 'boolean')
      throw new TypeError('Invalid Hono header')
    context.header(name, value ?? undefined, { append })
  } else throw new Error('Invalid Hono operation')
  return new Uint8Array()
}

function requestMetadata(request?: Request) {
  const cf: unknown = request && 'cf' in request ? request.cf : undefined
  if (cf === undefined || cf === null) return json(null)
  if (!isRecord(cf) || Array.isArray(cf)) throw new TypeError('Invalid incoming properties')
  return json({
    colo: cf.colo,
    country: cf.country,
    is_eu_country: cf.isEUCountry === '1' ? true : cf.isEUCountry,
    continent: cf.continent,
    region: cf.region,
    region_code: cf.regionCode,
    city: cf.city,
    postal_code: cf.postalCode,
    metro_code: cf.metroCode,
    latitude: cf.latitude,
    longitude: cf.longitude,
    timezone: cf.timezone,
    asn: cf.asn,
    as_organization: cf.asOrganization,
    http_protocol: cf.httpProtocol,
    request_priority: cf.requestPriority,
    client_accept_encoding: cf.clientAcceptEncoding,
    client_tcp_rtt_ms: cf.clientTcpRtt,
    client_quic_rtt_ms: cf.clientQuicRtt,
    delivery_rate_bytes_per_sec: isRecord(cf.edgeL4) ? cf.edgeL4.deliveryRate : undefined,
  })
}

export async function runFetchCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  switch (op) {
    case 'binding.secret': {
      const secret = binding(ctx.env, args.name)
      if (!isSecretBinding(secret)) throw new TypeError('Invalid Secrets Store binding')
      const value = await secret.get()
      if (typeof value !== 'string' || !value.isWellFormed())
        throw new TypeError('Invalid Secrets Store result')
      return encoder.encode(value)
    }
    case 'binding.limit': {
      const limiter = binding(ctx.env, args.binding)
      const { key, delta } = args
      if (!isRateLimiter(limiter)) throw new TypeError('Invalid rate limiter')
      if (
        typeof key !== 'string' ||
        typeof delta !== 'number' ||
        !Number.isInteger(delta) ||
        delta < 1 ||
        delta > 0xffffffff
      )
        throw new TypeError('Invalid rate limit arguments')
      const result = await limiter.limit({ key, delta })
      if (!isRecord(result) || typeof result.success !== 'boolean')
        throw new TypeError('Invalid rate limit result')
      return json(result.success)
    }
    case 'binding.dispatch': {
      const namespace = binding(ctx.env, args.binding)
      if (!isDispatchNamespace(namespace)) throw new TypeError('Invalid dispatch namespace')
      if (typeof args.script !== 'string' || !args.script.trim())
        throw new TypeError('Invalid script name')
      const target = namespace.get(args.script, {}, dispatchOptions(args.options))
      if (!isFetcher(target)) throw new TypeError('Invalid dispatched Worker')
      return json(ctx.save(target))
    }
    case 'binding.get':
      return json(ctx.save(binding(ctx.env, args.name)))
    case 'binding.json':
      return encodePlainJson(binding(ctx.env, args.name))
    case 'value.field':
    case 'value.get': {
      const obj = ctx.value(args.id)
      const key = args.key
      if (!isRecord(obj) || typeof key !== 'string' || !Object.hasOwn(obj, key))
        throw new TypeError('Missing value property')
      return op === 'value.field' ? encodePlainJson(obj[key]) : json(ctx.save(obj[key]))
    }
    case 'value.json':
      return encodePlainJson(ctx.value(args.id))
    case 'value.parse':
      return json(ctx.save(decodePlainJson(body)))
    case 'request.metadata':
      return requestMetadata(ctx.request)
    case 'request.cf': {
      const req = ctx.request
      if (!req || !('cf' in req) || !req.cf) throw new Error('Missing incoming properties')
      return json(req.cf)
    }
    case 'request.formData': {
      const form = await parseFormData(args.content_type, bodyBytes(body))
      return json(form && formEntries(ctx, form))
    }
    case 'request.formStream':
      return readFormStream(ctx, args)
    case 'request.aborted':
      return json(requestSignal(ctx).aborted)
    case 'request.body': {
      if (ctx.hono?.delegated) throw new Error('Request already delegated')
      const stream = ctx.request?.body
      if (!stream) return json(null)
      if (ctx.request?.bodyUsed || ctx.requestStream) throw new Error('Body already consumed')
      ctx.requestStream = ctx.streams.add(stream)
      return json(ctx.requestStream)
    }
    case 'fetch.send':
    case 'fetch.stream': {
      const target = fetchTarget(ctx, args.target)
      const init: RequestInit & { duplex?: string } = fetchRequestInit(args)
      const encoding = args.encode_response_body
      if (encoding !== undefined && encoding !== 'automatic' && encoding !== 'manual')
        throw new TypeError('Invalid response body encoding')
      const cancellation = fetchCancellation(ctx, args)
      const req = decodeRequest(body, 'strict')
      let input: ReadableStream<Uint8Array> | undefined
      let producer: AbortSignal | undefined
      const { stream, form } = args
      const hasStream = stream !== undefined && stream !== 0
      if (hasStream || form !== undefined) {
        if (req.method === 'GET' || req.method === 'HEAD')
          throw new TypeError(`${req.method} cannot have a body`)
        if (req.body || (hasStream && form !== undefined)) throw new Error('Duplicate request body')
        if (form !== undefined) {
          const encoded = encodeForm(ctx, form)
          input = encoded.input
          producer = encoded.signal
          const headers = new Headers(req.headers)
          headers.set('content-type', encoded.contentType)
          headers.delete('content-length')
          init.headers = headers
        } else {
          if (typeof stream !== 'number' || !Number.isSafeInteger(stream) || stream < 1)
            throw new TypeError('Invalid fetch stream')
          producer = ctx.streams.signal(stream)
          input = ctx.streams.take(stream)
        }
        init.body = input
        init.duplex = 'half'
      }
      let response: Response | undefined
      try {
        return await withFetchSignal(cancellation, producer, async (signal) => {
          const request = new Request(req, { ...init, signal })
          if (input) input = request.body ?? input
          response =
            encoding === 'manual'
              ? await target.fetch(request, { encodeResponseBody: encoding })
              : await target.fetch(request)
          if (signal?.aborted) {
            void cancelUnused(response.body)
            signal.throwIfAborted()
          }
          if (args.redirect === 'error' && [301, 302, 303, 307, 308].includes(response.status))
            throw new Error('Unexpected redirect')
          if (op === 'fetch.stream') return ctx.streams.encodeResponse(response, encoding)
          return encodeResponse(
            response,
            undefined,
            response.statusText,
            encoding,
            cancellation.timeout || cancellation.client ? signal : undefined,
          )
        })
      } catch (error) {
        void cancelUnused(response ? response.body : input)
        throw error
      }
    }
    default:
      throw new Error('Unknown host operation')
  }
}

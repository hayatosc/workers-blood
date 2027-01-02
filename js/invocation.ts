import {
  encoder,
  positiveInteger,
  isUnsigned,
  bodyBytes,
  decodeWireText,
  encodeResponse,
  fixedLengthStream,
  positiveU32,
  readerChunks,
  type startResponse,
} from './abi.ts'
import type { WebSocketConnection } from './websocket.ts'
import type { Sockets } from './sockets.ts'
import type { QueueDelivery } from './queue.ts'
import type { DurableObjectStateLike, HonoContextLike } from './worker.ts'
import type { EmailDelivery } from './email.ts'
import type { Transactions } from './transaction.ts'
import type { WorkflowRun } from './workflow.ts'

export function json(value: unknown): Uint8Array {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('Not a JSON value')
  return encoder.encode(text)
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value)
}

export function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  for (const item of value) if (typeof item !== 'string') return false
  return true
}

export function isBindingTarget(value: unknown): value is Record<string, unknown> {
  return isObject(value) || typeof value === 'function'
}

export function isFetcher(
  value: unknown,
): value is Record<string, unknown> & Pick<typeof globalThis, 'fetch'> {
  return isBindingTarget(value) && 'fetch' in value && typeof value.fetch === 'function'
}

export function isBodyStream(value: unknown): value is ReadableStream<Uint8Array> {
  return value instanceof ReadableStream
}

export function hasMethod<K extends string>(
  value: unknown,
  key: K,
): value is Record<string, unknown> & Record<K, (...args: unknown[]) => unknown> {
  return isBindingTarget(value) && typeof value[key] === 'function'
}

type JsonKind = 'RPC' | 'JSON'

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export function isJsonScalar(value: unknown) {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)))
  )
}

export function plainJson(value: unknown, kind: JsonKind = 'JSON'): JsonValue {
  checkJson(value, kind, new Set())
  return value
}

export function decodePlainJson(bytes: Uint8Array, kind: JsonKind = 'JSON'): JsonValue {
  return plainJson(JSON.parse(decodeWireText(bytes)), kind)
}

export function isDisposable(value: unknown): value is Disposable {
  return (
    isBindingTarget(value) && Symbol.dispose in value && typeof value[Symbol.dispose] === 'function'
  )
}

function checkJson(value: unknown, kind: JsonKind, parents: Set<object>): asserts value is JsonValue
function checkJson(value: unknown, kind: 'host', parents: Set<object>): JsonValue
function checkJson(value: unknown, kind: JsonKind | 'host', parents: Set<object>): unknown {
  if (isJsonScalar(value)) return value
  if (typeof value === 'number')
    throw new TypeError(`Invalid ${kind === 'RPC' ? 'RPC' : 'JSON'} number`)
  if (kind === 'host' && ArrayBuffer.isView(value)) {
    if (
      value instanceof Int8Array ||
      value instanceof Uint8Array ||
      value instanceof Uint8ClampedArray ||
      value instanceof Int16Array ||
      value instanceof Uint16Array ||
      value instanceof Int32Array ||
      value instanceof Uint32Array ||
      value instanceof Float32Array ||
      value instanceof Float64Array
    ) {
      const numbers = Array<number>(value.length)
      for (let i = 0; i < value.length; i++) {
        if (!Number.isFinite(value[i])) throw new TypeError('Invalid host number')
        numbers[i] = value[i]
      }
      return numbers
    }
    throw new TypeError('Invalid host bytes')
  }
  if (!isObject(value) || parents.has(value)) throw new TypeError(`Invalid ${kind} value`)
  const proto: unknown = Object.getPrototypeOf(value)
  const array = Array.isArray(value)
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
    throw new TypeError(`Invalid ${kind} object`)
  parents.add(value)
  if (kind === 'host' && array) {
    if (Object.keys(value).length !== value.length) throw new TypeError('Invalid host array')
    const items = Array<JsonValue>(value.length)
    for (let i = 0; i < value.length; i++) items[i] = checkJson(value[i], 'host', parents)
    parents.delete(value)
    return items
  }
  const out: Record<string, JsonValue> | undefined = kind === 'host' ? {} : undefined
  let index = 0
  for (const key of Reflect.ownKeys(value)) {
    if (kind !== 'JSON' && key === Symbol.dispose && isDisposable(value)) continue
    if (array && key === 'length') continue
    if (array && key !== String(index++)) throw new TypeError(`Invalid ${kind} index`)
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !property?.enumerable || !('value' in property))
      throw new TypeError(`Invalid ${kind} property`)
    if (kind !== 'host') checkJson(property.value, kind, parents)
    else if (out && property.value !== undefined) {
      Object.defineProperty(out, key, {
        value: checkJson(property.value, 'host', parents),
        enumerable: true,
      })
    }
  }
  if (array && index !== value.length) throw new TypeError(`Invalid ${kind} array`)
  parents.delete(value)
  return out
}

export function encodePlainJson(value: unknown, kind: JsonKind = 'JSON'): Uint8Array {
  return json(plainJson(value, kind))
}

export function takeHostJson(value: unknown): JsonValue {
  try {
    return checkJson(value, 'host', new Set())
  } finally {
    if (isDisposable(value)) value[Symbol.dispose]()
  }
}

export function encodeHostJson(value: unknown): Uint8Array {
  return json(takeHostJson(value))
}

export function bindingMethod(value: unknown, key: string): (...args: unknown[]) => unknown {
  const method = isBindingTarget(value) && value[key]
  if (typeof method !== 'function') throw new TypeError(`Invalid ${key} binding`)
  return (...args): unknown => Reflect.apply(method, value, args)
}

export class MissingBinding extends Error {}

export function lookupBinding(env: Record<string, unknown>, name: unknown): unknown {
  return typeof name === 'string' && Object.hasOwn(env, name) ? env[name] : undefined
}

export function binding(env: Record<string, unknown>, name: unknown): unknown {
  const value = lookupBinding(env, name)
  if (value === undefined) throw new MissingBinding('Binding not found')
  return value
}

/** A class binding, or this Worker's own export of that name, which needs no binding. */
export function classBinding(ctx: Pick<Invocation, 'env' | 'exports'>, name: unknown): unknown {
  const bound = lookupBinding(ctx.env, name)
  if (bound !== undefined) return bound
  if (typeof name === 'string' && ctx.exports && !(name in Object.prototype)) {
    const own = ctx.exports[name]
    if (own !== undefined) return own
  }
  throw new MissingBinding('Binding not found')
}

export async function cancelUnused(stream: ReadableStream<Uint8Array> | null | undefined) {
  if (stream && !stream.locked) await stream.cancel().catch(() => undefined)
}

export function timeoutMs(value: unknown, operation: string): number | undefined {
  if (value === undefined) return undefined
  if (!isUnsigned(value, 0x7fff_ffff)) throw new TypeError(`Invalid ${operation} timeout`)
  return value
}

interface Source {
  stream: ReadableStream<Uint8Array>
  signal?: AbortSignal
  reader?: ReadableStreamDefaultReader<Uint8Array>
  pending?: Uint8Array
  reading?: boolean
  ended?: boolean
}

function takeChunk(source: Source, bytes: Uint8Array, capacity: number) {
  source.pending = bytes.byteLength > capacity ? bytes.subarray(capacity) : undefined
  return source.pending ? bytes.subarray(0, capacity) : bytes
}

function appendChunk(chunk: Uint8Array, capacity: number, part?: Uint8Array<ArrayBuffer>) {
  part ??= new Uint8Array(new ArrayBuffer(0, { maxByteLength: capacity }))
  const offset = part.byteLength
  part.buffer.resize(offset + chunk.byteLength)
  part.set(chunk, offset)
  return part
}

export function readerStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  teeBranch = false,
  prefix?: Uint8Array,
) {
  let cancelled = false
  let pending = prefix
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (pending) {
            controller.enqueue(pending)
            pending = undefined
            return
          }
          const chunk = await reader.read()
          if (cancelled) return
          if (chunk.done) {
            reader.releaseLock()
            controller.close()
          } else controller.enqueue(chunk.value)
        } catch (error) {
          if (cancelled) return
          reader.releaseLock()
          throw error
        }
      },
      cancel(reason: unknown) {
        cancelled = true
        try {
          const cancellation = reader.cancel(reason)
          if (!teeBranch) return cancellation
          void cancellation.catch(() => undefined)
          return undefined
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 0 },
  )
}

export class Streams {
  private sources = new Map<number, Source>()
  private transferred?: WeakSet<AbortSignal>
  private nextId = 1

  dispose(preserve?: ReadableStream<Uint8Array> | null, producers?: Set<AbortSignal>) {
    if (producers && this.transferred) {
      for (const signal of producers) if (this.transferred.has(signal)) return
    }
    for (const source of this.sources.values()) {
      if (source.ended) continue
      if (source.reading && source.reader && source.stream !== preserve) {
        void source.reader.cancel().catch(() => undefined)
        continue
      }
      source.reader?.releaseLock()
      if (source.stream !== preserve) void cancelUnused(source.stream)
    }
    this.sources.clear()
  }

  add(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): { id: number } {
    if (stream.locked) throw new TypeError('Stream already locked')
    const id = this.nextId++
    this.sources.set(id, { stream, signal })
    return { id }
  }

  async encodeResponse(
    response: Response,
    encoding?: ResponseInit['encodeBody'],
  ): Promise<Uint8Array> {
    const body = response.body
    let id = 0
    try {
      if (response.bodyUsed) throw new TypeError('Response body already consumed')
      if (body) id = this.add(body).id
      return await encodeResponse(response, id, response.statusText, encoding)
    } catch (error) {
      if (id) this.sources.delete(id)
      void cancelUnused(body)
      throw error
    }
  }

  private get(id: number): Source {
    const source = this.sources.get(id)
    if (!source) throw new Error('Unknown stream')
    return source
  }

  private transferable(id: number): Source {
    const source = this.get(id)
    if (source.reading) throw new Error('Stream read in progress')
    if (!source.reader && !source.ended && source.stream.locked)
      throw new Error('Stream already locked')
    return source
  }

  signal(id: number): AbortSignal | undefined {
    return this.transferable(id).signal
  }

  take(id: number): ReadableStream<Uint8Array> {
    const source = this.transferable(id)
    const stream = this.detach(id, source)
    if (source.signal) (this.transferred ??= new WeakSet()).add(source.signal)
    return stream
  }

  takeForTransform(id: number): ReadableStream<Uint8Array> {
    return this.detach(id, this.transferable(id))
  }

  private detach(id: number, source: Source): ReadableStream<Uint8Array> {
    this.sources.delete(id)
    if (source.ended) return new ReadableStream<Uint8Array>({ start: (c) => c.close() })
    return source.reader ? readerStream(source.reader, false, source.pending) : source.stream
  }

  private async read(
    id: number,
    source: Source,
    capacity: number,
    timeout?: number,
    fill = false,
  ): Promise<Uint8Array> {
    if (source.ended) return new Uint8Array()
    if (source.reading) throw new Error('Stream read in progress')
    const reader = (source.reader ??= source.stream.getReader())
    source.reading = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let expired: DOMException | undefined
    try {
      let part: Uint8Array<ArrayBuffer> | undefined
      if (source.pending) {
        if (!fill || source.pending.byteLength >= capacity)
          return takeChunk(source, source.pending, capacity)
        part = appendChunk(source.pending, capacity)
        source.pending = undefined
      }
      if (timeout) {
        timer = setTimeout(() => {
          expired = new DOMException('Stream read timed out', 'TimeoutError')
          void reader.cancel(expired).catch(() => undefined)
        }, timeout)
      }
      for await (const chunk of readerChunks(reader)) {
        if (expired) throw expired
        if (!chunk.byteLength) continue
        const bytes = takeChunk(source, chunk, capacity - (part?.byteLength ?? 0))
        if (!fill || bytes.byteLength === capacity) return bytes
        part = appendChunk(bytes, capacity, part)
        if (part.byteLength === capacity) return part
      }
      if (expired) throw expired
      reader.releaseLock()
      source.reader = undefined
      source.ended = true
      return part ?? new Uint8Array()
    } catch (error) {
      this.sources.delete(id)
      reader.releaseLock()
      throw expired ?? error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      source.reading = false
    }
  }

  async collect(id: unknown, limit: number): Promise<Uint8Array | number> {
    if (typeof id !== 'number') throw new TypeError('Invalid stream id')
    const source = this.get(id)
    const bytes = await this.read(id, source, limit + 1, undefined, true)
    if (!this.sources.has(id)) throw new Error('Unknown stream')
    if (bytes.byteLength <= limit) return bytes
    const size = bytes.byteLength + (source.pending?.byteLength ?? 0)
    await this.run('stream.discard', id)
    return size
  }

  async run(op: string, id: unknown, option?: unknown, timeout?: unknown): Promise<Uint8Array> {
    if (typeof id !== 'number') throw new TypeError('Invalid stream id')
    const source = this.get(id)
    switch (op) {
      case 'stream.tee': {
        const [left, right] = this.takeForTransform(id).tee()
        const first = this.add(readerStream(left.getReader(), true), source.signal)
        const second = this.add(readerStream(right.getReader(), true), source.signal)
        return json({ first, second })
      }
      case 'stream.withLength':
      case 'stream.compress':
      case 'stream.decompress': {
        const input = this.takeForTransform(id)
        try {
          if (op === 'stream.withLength') {
            const stream = input.pipeThrough(fixedLengthStream(option))
            return json(this.add(stream, source.signal))
          }
          const format = option
          if (format !== 'gzip' && format !== 'deflate' && format !== 'deflate-raw')
            throw new TypeError('Invalid compression format')
          const codec =
            op === 'stream.compress'
              ? new CompressionStream(format)
              : new DecompressionStream(format)
          const bytes: ReadableStream<ArrayBuffer | ArrayBufferView> = input
          return json(this.add(bytes.pipeThrough(codec), source.signal))
        } catch (error) {
          void cancelUnused(input)
          throw error
        }
      }
      case 'stream.used':
        return json(Boolean(source.reader || source.ended))
      case 'stream.discard':
      case 'stream.cancel':
        this.sources.delete(id)
        source.reader?.releaseLock()
        if (op === 'stream.discard') void cancelUnused(source.stream)
        else await source.stream.cancel()
        return new Uint8Array()
      case 'stream.read':
        return this.read(id, source, Infinity, timeoutMs(timeout, 'stream read'))
      case 'stream.part': {
        if (!positiveU32(option)) throw new TypeError('Invalid part size')
        const bytes = await this.read(id, source, option, timeoutMs(timeout, 'stream read'), true)
        if (!this.sources.has(id)) throw new Error('Unknown stream')
        if (!bytes.byteLength) return json(null)
        const body = this.add(new Blob([bodyBytes(bytes)]).stream())
        return json({ body, size: bytes.byteLength })
      }
      case 'stream.readInto':
        if (!positiveInteger(option)) throw new TypeError('Invalid read capacity')
        return this.read(id, source, option, timeoutMs(timeout, 'stream read'))
      default:
        throw new Error('Unknown stream operation')
    }
  }
}

interface TraceIdentity {
  traceId: string
  spanId: string
  traceFlags: number
}

interface SpanLike {
  readonly isTraced: boolean
  spanContext(): TraceIdentity
  setAttribute(key: string, value: string | number | boolean): unknown
  updateName?(name: string): unknown
  setStatus(status: { code: 'ok' | 'error' }): unknown
  addLink?(link: { context: TraceIdentity }): unknown
  end(): void
}

export interface TracingLike {
  getActiveSpan(): SpanLike | undefined
  startSpan(name: string): SpanLike
  withActiveSpan?<T>(span: SpanLike, run: () => T): T
}

function validIdentity(value: unknown): value is TraceIdentity {
  return (
    isRecord(value) &&
    typeof value.traceId === 'string' &&
    /^(?!0{32})[0-9a-f]{32}$/u.test(value.traceId) &&
    typeof value.spanId === 'string' &&
    /^(?!0{16})[0-9a-f]{16}$/u.test(value.spanId) &&
    typeof value.traceFlags === 'number' &&
    Number.isInteger(value.traceFlags) &&
    value.traceFlags >= 0 &&
    value.traceFlags <= 255
  )
}

export function encodeActiveSpanContext(tracing?: TracingLike) {
  const context = tracing?.getActiveSpan()?.spanContext()
  if (!validIdentity(context)) return undefined
  const { traceId, spanId, traceFlags } = context
  return json({ traceId, spanId, traceFlags })
}

export function spanFields(span: SpanLike, fields: unknown) {
  if (!isRecord(fields)) return
  for (const [key, value] of Object.entries(fields)) {
    if (
      typeof value === 'boolean' ||
      typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      span.setAttribute(key, value)
  }
}

export class TraceSpans {
  private readonly open = new Map<string, SpanLike>()

  private readonly tracing: TracingLike

  constructor(tracing: TracingLike) {
    this.tracing = tracing
  }

  private lookup(traceId: unknown, spanId: string) {
    const span = this.open.get(spanId)
    return span?.spanContext().traceId === traceId ? span : undefined
  }

  emit(traceId: unknown, spanId: string, write: () => void) {
    let emitted = false
    try {
      const span = this.lookup(traceId, spanId)
      if (span && this.tracing.withActiveSpan) {
        this.tracing.withActiveSpan(span, () => {
          emitted = true
          write()
        })
        return
      }
    } catch {
      if (emitted) return
    }
    write()
  }

  begin(record: unknown, write: (bytes: Uint8Array) => number): number {
    if (!isRecord(record) || typeof record.name !== 'string') return -1
    const { name, target, parent, fields } = record
    if (parent !== null && !validIdentity(parent)) return -1
    const { tracing } = this
    const local =
      parent && tracing.withActiveSpan ? this.lookup(parent.traceId, parent.spanId) : undefined
    const current = local ?? tracing.getActiveSpan()
    const parentContext = current?.spanContext()
    const span =
      local && tracing.withActiveSpan
        ? tracing.withActiveSpan(local, () => tracing.startSpan(name))
        : tracing.startSpan(name)
    let saved = false
    try {
      if (!span.isTraced) return 0
      const context = span.spanContext()
      if (!validIdentity(context) || this.open.has(context.spanId)) return -1
      if (
        parent &&
        (parent.spanId !== parentContext?.spanId || parent.traceId !== parentContext.traceId)
      ) {
        span.addLink?.({ context: parent })
      }
      if (typeof target === 'string' && target) span.setAttribute('blood.target', target)
      spanFields(span, fields)
      const count = write(
        json({
          context,
          parent_id: validIdentity(parentContext) ? parentContext.spanId : null,
          started_ms: Math.floor(performance.now()),
        }),
      )
      if (count > 0) {
        this.open.set(context.spanId, span)
        saved = true
      }
      return count
    } finally {
      if (!saved) span.end()
    }
  }

  end(record: unknown) {
    if (!isRecord(record) || typeof record.span_id !== 'string') return
    const span = this.open.get(record.span_id)
    if (!span) return
    this.open.delete(record.span_id)
    try {
      spanFields(span, record.fields)
      const code = record.status
      if (code === 'ok' || code === 'error') span.setStatus({ code })
    } finally {
      span.end()
    }
  }

  dispose() {
    if (this.open.size === 0) return
    for (const span of [...this.open.values()].toReversed()) {
      try {
        span.end()
      } catch {
        continue
      }
    }
    this.open.clear()
  }
}

export class Invocation {
  readonly env: Record<string, unknown>
  private streamHandles?: Streams
  private values?: unknown[]
  /** The derived class this event arrived at. */
  readonly className?: string
  /** `ctx.exports`: this Worker's own classes. */
  exports?: Record<string, unknown>
  noRetry?: () => void
  sockets?: Sockets
  websocket?: WebSocketConnection
  upgrade?: { headers: Headers; initial: Uint8Array } | { response: Response }
  queue?: QueueDelivery
  email?: EmailDelivery
  durable?: DurableObjectStateLike
  workflow?: WorkflowRun
  transactions?: Transactions
  /** SQL cursors that are still open. Blood closes them, unless it traps. */
  cursors?: Set<{ close(): void }>
  analyticsWrites = 0
  request?: Request
  hono?: { context: HonoContextLike; next?: () => Promise<void>; delegated: boolean }
  requestStream?: { id: number }
  rpcInput?: { id: number } | null
  responseBody?: ReadableStream<Uint8Array>
  publish?: (response: Response) => void
  writer?: ReturnType<typeof startResponse>['writer']
  passThrough = false

  private activeConsumers = 0
  private producers?: Set<AbortSignal>

  constructor(env: Record<string, unknown>, className?: string) {
    this.env = env
    this.className = className
  }

  get streams(): Streams {
    return (this.streamHandles ??= new Streams())
  }

  async runEntry<T>(run: () => Promise<T>, producer?: AbortSignal): Promise<T> {
    if (producer) (this.producers ??= new Set()).add(producer)
    else this.activeConsumers++
    try {
      return await run()
    } finally {
      if (producer) this.releaseProducer(producer)
      else {
        this.activeConsumers--
        this.disposeIfIdle()
      }
    }
  }

  releaseProducer(signal: AbortSignal) {
    this.producers?.delete(signal)
    this.disposeIfIdle()
  }

  private disposeIfIdle() {
    if (this.activeConsumers !== 0) return
    // A body still being produced may have one open.
    if (!this.producers?.size) {
      for (const cursor of this.cursors ?? []) cursor.close()
      this.cursors = undefined
      this.transactions?.dispose()
    }
    this.streamHandles?.dispose(this.passThrough ? this.request?.body : undefined, this.producers)
  }

  save(value: unknown): { id: number } {
    return { id: (this.values ??= []).push(value) }
  }

  value(id: unknown): unknown {
    if (!positiveU32(id) || !this.values || id > this.values.length)
      throw new Error('Unknown value')
    return this.values[id - 1]
  }
}

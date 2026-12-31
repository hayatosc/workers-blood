// Binary queue batch/result wire protocol matching `pkg/workers/src/queue_abi.blood`.
//
// Magic: 0x31514B57 ("WKQ1") little-endian u32.

import { decodeWireText } from './abi.ts'
import { binding, isRecord, json, type Invocation } from './invocation.ts'

export const QUEUE_ABI_MAGIC = 0x31514b57
export const QUEUE_ABI_KIND_BATCH = 1
export const QUEUE_ABI_KIND_RESULTS = 2
export const QUEUE_DISP_ACK = 0
export const QUEUE_DISP_RETRY = 1
export const QUEUE_MAX_DELAY_SEC = 86400
export const QUEUE_BATCH_MAX_MESSAGES = 100
export const QUEUE_MESSAGE_MAX_BYTES = 128000
export const QUEUE_BATCH_MAX_BYTES = 256000

export interface QueueMessageLike {
  id: string
  timestamp?: Date | number
  attempts?: number
  body?: unknown
  ack(): void
  retry(opts?: { delaySeconds?: number }): void
}

export interface QueueBatchLike {
  queue?: string
  metadata?: { metrics?: unknown }
  messages: QueueMessageLike[]
  ackAll?(): void
  retryAll?(opts?: { delaySeconds?: number }): void
}

export type QueueDisposition = { kind: 'ack' } | { kind: 'retry'; delaySeconds: number }

export interface DecodedQueueBatchForTest {
  queue: string
  messages: Array<{
    id: string
    timestampMs: number
    attempts: number
    body: Uint8Array
  }>
}

const encoder = new TextEncoder()

class WireWriter {
  buf: Uint8Array
  view: DataView
  pos: number

  constructor(initialSize = 256) {
    this.buf = new Uint8Array(initialSize)
    this.view = new DataView(this.buf.buffer)
    this.pos = 0
  }

  ensure(extra: number): void {
    const needed = this.pos + extra
    if (needed <= this.buf.byteLength) return
    let next = this.buf.byteLength
    while (next < needed) next *= 2
    const grown = new Uint8Array(next)
    grown.set(this.buf.subarray(0, this.pos))
    this.buf = grown
    this.view = new DataView(this.buf.buffer)
  }

  writeU8(v: number): void {
    this.ensure(1)
    this.view.setUint8(this.pos, v)
    this.pos += 1
  }

  writeU32(v: number): void {
    this.ensure(4)
    this.view.setUint32(this.pos, v >>> 0, true)
    this.pos += 4
  }

  writeU64(v: number | bigint): void {
    const n = BigInt(v)
    this.ensure(8)
    this.view.setBigUint64(this.pos, n, true)
    this.pos += 8
  }

  writeBytes(bytes: Uint8Array): void {
    this.writeU32(bytes.byteLength)
    this.ensure(bytes.byteLength)
    this.buf.set(bytes, this.pos)
    this.pos += bytes.byteLength
  }

  writeStr(s: string): void {
    this.writeBytes(encoder.encode(s))
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos)
  }
}

class WireReader {
  bytes: Uint8Array
  view: DataView
  pos: number

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.pos = 0
  }

  ensure(n: number): void {
    if (n > this.bytes.byteLength - this.pos) {
      throw new Error(`WKQ1 truncated at offset ${this.pos}, needed ${n} bytes`)
    }
  }

  readU8(): number {
    this.ensure(1)
    const v = this.view.getUint8(this.pos)
    this.pos += 1
    return v
  }

  readU32(): number {
    this.ensure(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }

  readU64(): number {
    this.ensure(8)
    const v = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return Number(v)
  }
}

function messageBytes(body: unknown): Uint8Array | undefined {
  if (body instanceof Uint8Array) return body
  if (body instanceof Uint8ClampedArray) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  return undefined
}

function encodeMessageBody(body: unknown): Uint8Array {
  const bytes = messageBytes(body)
  if (bytes) return bytes
  if (typeof body === 'string') return encoder.encode(body)
  return encoder.encode(JSON.stringify(body ?? null))
}

// Only wb_handle_queue_v8 opts in to metadata-only WKQ1: bodies stay on the
// invocation so cyclic and other structured-clone values never go through JSON.
export function encodeQueueBatch(
  batch: {
    queue?: string
    messages?: Array<Pick<QueueMessageLike, 'id' | 'timestamp' | 'attempts' | 'body'>>
  },
  referencesOnly = false,
): Uint8Array {
  const w = new WireWriter()
  w.writeU32(QUEUE_ABI_MAGIC)
  w.writeU8(QUEUE_ABI_KIND_BATCH)
  w.writeStr(batch.queue ?? '')
  const messages = batch.messages ?? []
  if (messages.length > QUEUE_BATCH_MAX_MESSAGES) throw new Error('invalid queue batch size')
  const ids = new Set<string>()
  w.writeU32(messages.length)
  for (const msg of messages) {
    const { id, attempts = 1 } = msg
    if (typeof id !== 'string' || !id || ids.has(id))
      throw new TypeError('Invalid queue message ID')
    ids.add(id)
    const ts = msg.timestamp instanceof Date ? msg.timestamp.getTime() : (msg.timestamp ?? 0)
    if (!Number.isSafeInteger(ts) || ts < 0) throw new TypeError('Invalid queue timestamp')
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 0xffffffff) {
      throw new TypeError('Invalid queue attempts')
    }
    w.writeStr(id)
    w.writeU64(ts)
    w.writeU32(attempts)
    if (referencesOnly) w.writeU32(0)
    else w.writeBytes(encodeMessageBody(msg.body))
  }
  return w.finish()
}

export function decodeQueueResults(bytes: Uint8Array): QueueDisposition[] {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== QUEUE_ABI_MAGIC) {
    throw new Error(`WKQ1 bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  if (kind !== QUEUE_ABI_KIND_RESULTS) {
    throw new Error(`WKQ1 bad kind: ${kind}`)
  }
  const count = r.readU32()
  if (count > QUEUE_BATCH_MAX_MESSAGES) throw new Error('invalid queue result count')
  const out: QueueDisposition[] = []
  for (let i = 0; i < count; i++) {
    const tag = r.readU8()
    const delaySec = r.readU64()
    if (tag === QUEUE_DISP_ACK) {
      if (delaySec !== 0) throw new Error('invalid queue delay on acknowledgement')
      out.push({ kind: 'ack' })
    } else if (tag === QUEUE_DISP_RETRY) {
      out.push({ kind: 'retry', delaySeconds: checkedDelay(delaySec) })
    } else {
      throw new Error(`WKQ1 bad disposition tag: ${tag}`)
    }
  }
  if (r.pos !== bytes.byteLength) {
    throw new Error(`WKQ1 trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  return out
}

export function applyQueueDispositions(
  batch: QueueBatchLike,
  dispositions: QueueDisposition[],
): void {
  if (dispositions.length !== batch.messages.length) {
    throw new Error(
      `queue disposition count mismatch: got ${dispositions.length}, expected ${batch.messages.length}`,
    )
  }
  for (const disp of dispositions) {
    if (disp.kind === 'retry') checkedDelay(disp.delaySeconds)
  }
  for (let i = 0; i < batch.messages.length; i++) {
    const msg = batch.messages[i]
    const disp = dispositions[i]
    if (disp.kind === 'ack') {
      msg.ack()
    } else {
      msg.retry({ delaySeconds: disp.delaySeconds })
    }
  }
}

export function decodeQueueBatchForTest(bytes: Uint8Array): DecodedQueueBatchForTest {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== QUEUE_ABI_MAGIC) throw new Error(`WKQ1 bad magic: 0x${magic.toString(16)}`)
  const kind = r.readU8()
  if (kind !== QUEUE_ABI_KIND_BATCH) throw new Error(`WKQ1 bad kind: ${kind}`)
  const readStr = (): string => {
    const n = r.readU32()
    r.ensure(n)
    const s = decodeWireText(r.bytes.subarray(r.pos, r.pos + n))
    r.pos += n
    return s
  }
  const queue = readStr()
  const count = r.readU32()
  const messages: DecodedQueueBatchForTest['messages'] = []
  for (let i = 0; i < count; i++) {
    const id = readStr()
    const timestampMs = r.readU64()
    const attempts = r.readU32()
    const bodyLen = r.readU32()
    r.ensure(bodyLen)
    const body = r.bytes.slice(r.pos, r.pos + bodyLen)
    r.pos += bodyLen
    messages.push({ id, timestampMs, attempts, body })
  }
  if (r.pos !== bytes.byteLength)
    throw new Error(`WKQ1 trailing bytes: ${bytes.byteLength - r.pos}`)
  return { queue, messages }
}

function checkedDelay(seconds: unknown): number {
  if (
    typeof seconds !== 'number' ||
    !Number.isInteger(seconds) ||
    seconds < 0 ||
    seconds > QUEUE_MAX_DELAY_SEC
  ) {
    throw new Error('invalid queue delay')
  }
  return seconds
}

function delayOptions(seconds: unknown): { delaySeconds?: number } {
  if (seconds === null || seconds === undefined) return {}
  return { delaySeconds: checkedDelay(seconds) }
}

function sendBody(contentType: unknown, bytes: Uint8Array, ctx: Invocation): unknown {
  switch (contentType) {
    case 'text':
      return decodeWireText(bytes)
    case 'bytes':
      return bytes.slice()
    case 'json':
      return JSON.parse(decodeWireText(bytes))
    case 'v8': {
      const ref: unknown = JSON.parse(decodeWireText(bytes))
      if (!isRecord(ref)) throw new Error('invalid queue V8 reference')
      return ctx.value(ref.id)
    }
    default:
      throw new Error('invalid queue content type')
  }
}

// Metadata describes consecutive byte slices. Validate every item before sending
// once, and use Cloudflare's flat MessageSendRequest options (not nested options).
function sendRequests(items: unknown, body: Uint8Array, ctx: Invocation) {
  if (!Array.isArray(items) || items.length === 0 || items.length > QUEUE_BATCH_MAX_MESSAGES)
    throw new Error('invalid queue batch size')
  let offset = 0
  let payloadBytes = 0
  const requests = items.map((item: unknown) => {
    if (!isRecord(item)) throw new Error('invalid queue message')
    const size = item.size
    if (
      typeof size !== 'number' ||
      !Number.isInteger(size) ||
      size < 0 ||
      size > QUEUE_MESSAGE_MAX_BYTES ||
      size > body.length - offset
    ) {
      throw new Error('invalid queue message size')
    }
    const contentType = item.content_type
    if (contentType !== 'v8') payloadBytes += size
    if (payloadBytes > QUEUE_BATCH_MAX_BYTES) throw new Error('queue batch too large')
    const value = sendBody(contentType, body.subarray(offset, offset + size), ctx)
    offset += size
    return { body: value, contentType, ...delayOptions(item.delay_sec) }
  })
  if (offset !== body.length) throw new Error('trailing queue message bytes')
  return requests
}

function isSendMethod(value: unknown): value is (body: unknown, options: unknown) => Promise<void> {
  return typeof value === 'function'
}

function hasMetrics(value: unknown): value is { metrics(): Promise<unknown> } {
  return isRecord(value) && typeof value.metrics === 'function'
}

function metric(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError('Invalid queue metric')
  return value
}

function encodeMetrics(value: unknown): Uint8Array {
  if (!isRecord(value)) throw new TypeError('Missing queue metrics')
  const { backlogCount, backlogBytes, oldestMessageTimestamp: timestamp } = value
  const oldest = timestamp instanceof Date ? timestamp.getTime() : timestamp
  return json({
    backlog_count: metric(backlogCount),
    backlog_bytes: metric(backlogBytes),
    oldest_message_timestamp_ms:
      oldest === undefined || oldest === null || (oldest === 0 && backlogCount === 0)
        ? null
        : metric(oldest),
  })
}

export async function runQueueCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'queue.metrics') {
    const queue = binding(ctx.env, args.binding)
    if (!hasMetrics(queue)) throw new TypeError('Queue metrics unavailable')
    return encodeMetrics(await queue.metrics())
  }
  if (op === 'queue.open' || op === 'queue.send' || op === 'queue.sendBatch') {
    const queue = binding(ctx.env, args.binding)
    if (!isRecord(queue)) throw new Error('invalid queue binding')
    if (op === 'queue.open') {
      if (!isSendMethod(queue.send) || !isSendMethod(queue.sendBatch))
        throw new Error('invalid queue binding')
      return json(true)
    }
    const requests = sendRequests(args.messages, body, ctx)
    if (op === 'queue.send') {
      if (!isSendMethod(queue.send) || requests.length !== 1) throw new Error('invalid queue send')
      const { body: value, ...options } = requests[0]
      await queue.send(value, options)
    } else {
      if (!isSendMethod(queue.sendBatch)) throw new Error('invalid queue sendBatch')
      await queue.sendBatch(requests, delayOptions(args.delay_sec))
    }
    return json(true)
  }

  const batch = ctx.batch
  if (!batch) throw new Error('no active queue batch')
  if (op === 'queue.batchMetrics') return encodeMetrics(batch.metadata?.metrics)
  if (op === 'queue.ackAll' || op === 'queue.retryAll') {
    if (ctx.queueHandled) throw new Error('queue batch already handled')
    // Reserve the one disposition before invoking the native method, including
    // during synchronous re-entry. A failed native call may be retried.
    ctx.queueHandled = true
    try {
      if (op === 'queue.ackAll') {
        if (!batch.ackAll) throw new Error('missing queue ackAll')
        batch.ackAll()
      } else {
        if (!batch.retryAll) throw new Error('missing queue retryAll')
        const options = delayOptions(args.delay_sec)
        batch.retryAll(options.delaySeconds === undefined ? undefined : options)
      }
    } catch (error) {
      ctx.queueHandled = false
      throw error
    }
    return json(true)
  }

  const message = batch.messages.find((candidate) => candidate.id === args.id)
  if (!message) throw new Error('unknown queue message')
  if (op === 'queue.dispose' || op === 'queue.implicit') {
    if (ctx.queueHandled || ctx.disposed.has(message.id)) throw new Error('Message already handled')
    ctx.disposed.add(message.id)
    if (op === 'queue.implicit') return new Uint8Array()
    try {
      applyQueueDispositions({ messages: [message] }, decodeQueueResults(body))
    } catch (error) {
      ctx.disposed.delete(message.id)
      throw error
    }
    return new Uint8Array()
  }
  const value = message.body
  switch (op) {
    case 'queue.stringBody':
      if (typeof value !== 'string') throw new Error('queue body is not a string')
      return json(value)
    case 'queue.bytesBody': {
      const bytes = messageBytes(value)
      if (!bytes) throw new Error('queue body is not bytes')
      return bytes
    }
    case 'queue.jsonBody':
      return json(value)
    case 'queue.v8Body':
      return json(ctx.save(value))
    default:
      throw new Error(`unknown queue operation: ${op}`)
  }
}

// Binary queue batch/result wire protocol matching `pkg/workers/src/queue_abi.blood`.
//
// Magic: 0x31514B57 ("WKQ1") little-endian u32.

export const QUEUE_ABI_MAGIC = 0x31514b57
export const QUEUE_ABI_KIND_BATCH = 1
export const QUEUE_ABI_KIND_RESULTS = 2
export const QUEUE_DISP_ACK = 0
export const QUEUE_DISP_RETRY = 1

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

class WireWriter {
  constructor(initialSize = 256) {
    this.buf = new Uint8Array(initialSize)
    this.view = new DataView(this.buf.buffer)
    this.pos = 0
  }

  ensure(extra) {
    const needed = this.pos + extra
    if (needed <= this.buf.byteLength) return
    let next = this.buf.byteLength
    while (next < needed) next *= 2
    const grown = new Uint8Array(next)
    grown.set(this.buf.subarray(0, this.pos))
    this.buf = grown
    this.view = new DataView(this.buf.buffer)
  }

  writeU8(v) {
    this.ensure(1)
    this.view.setUint8(this.pos, v)
    this.pos += 1
  }

  writeU32(v) {
    this.ensure(4)
    this.view.setUint32(this.pos, v >>> 0, true)
    this.pos += 4
  }

  writeU64(v) {
    const n = BigInt(v)
    this.ensure(8)
    this.view.setBigUint64(this.pos, n, true)
    this.pos += 8
  }

  writeBytes(bytes) {
    this.writeU32(bytes.byteLength)
    this.ensure(bytes.byteLength)
    this.buf.set(bytes, this.pos)
    this.pos += bytes.byteLength
  }

  writeStr(s) {
    this.writeBytes(encoder.encode(s))
  }

  finish() {
    return this.buf.subarray(0, this.pos)
  }
}

class WireReader {
  constructor(bytes) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.pos = 0
  }

  ensure(n) {
    if (n > this.bytes.byteLength - this.pos) {
      throw new Error(`WKQ1 truncated at offset ${this.pos}, needed ${n} bytes`)
    }
  }

  readU8() {
    this.ensure(1)
    const v = this.view.getUint8(this.pos)
    this.pos += 1
    return v
  }

  readU32() {
    this.ensure(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }

  readU64() {
    this.ensure(8)
    const v = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return Number(v)
  }
}

function encodeMessageBody(body) {
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (typeof body === 'string') return encoder.encode(body)
  return encoder.encode(JSON.stringify(body ?? null))
}

export function encodeQueueBatch(batch) {
  const w = new WireWriter()
  w.writeU32(QUEUE_ABI_MAGIC)
  w.writeU8(QUEUE_ABI_KIND_BATCH)
  w.writeStr(batch.queue ?? '')
  const messages = batch.messages ?? []
  w.writeU32(messages.length)
  for (const msg of messages) {
    w.writeStr(String(msg.id ?? ''))
    const ts = msg.timestamp instanceof Date ? msg.timestamp.getTime() : Number(msg.timestamp ?? 0)
    w.writeU64(Math.max(0, Math.trunc(ts)))
    w.writeU32(Number(msg.attempts ?? 1))
    w.writeBytes(encodeMessageBody(msg.body))
  }
  return w.finish()
}

export function decodeQueueResults(bytes) {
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
  const out = []
  for (let i = 0; i < count; i++) {
    const tag = r.readU8()
    const delaySec = r.readU64()
    if (tag === QUEUE_DISP_ACK) {
      out.push({ kind: 'ack' })
    } else if (tag === QUEUE_DISP_RETRY) {
      out.push({ kind: 'retry', delaySeconds: delaySec })
    } else {
      throw new Error(`WKQ1 bad disposition tag: ${tag}`)
    }
  }
  if (r.pos !== bytes.byteLength) {
    throw new Error(`WKQ1 trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  return out
}

export function applyQueueDispositions(batch, dispositions) {
  if (dispositions.length !== batch.messages.length) {
    throw new Error(
      `queue disposition count mismatch: got ${dispositions.length}, expected ${batch.messages.length}`
    )
  }
  for (let i = 0; i < batch.messages.length; i++) {
    const msg = batch.messages[i]
    const disp = dispositions[i]
    if (disp.kind === 'ack') {
      msg.ack()
    } else {
      msg.retry(disp.delaySeconds > 0 ? { delaySeconds: disp.delaySeconds } : undefined)
    }
  }
}

export function decodeQueueBatchForTest(bytes) {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== QUEUE_ABI_MAGIC) throw new Error(`WKQ1 bad magic: 0x${magic.toString(16)}`)
  const kind = r.readU8()
  if (kind !== QUEUE_ABI_KIND_BATCH) throw new Error(`WKQ1 bad kind: ${kind}`)
  const readStr = () => {
    const n = r.readU32()
    r.ensure(n)
    const s = decoder.decode(r.bytes.subarray(r.pos, r.pos + n))
    r.pos += n
    return s
  }
  const queue = readStr()
  const count = r.readU32()
  const messages = []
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
  if (r.pos !== bytes.byteLength) throw new Error(`WKQ1 trailing bytes: ${bytes.byteLength - r.pos}`)
  return { queue, messages }
}

// Binary request/response wire protocol matching `pkg/workers/src/abi.blood`.
//
// Magic: 0x31424B57 ("WKB1") little-endian u32.
// Request (kind = 1): method, url, path, query, headers[], body.
// Response (kind = 2, 3 or 4): status (u16 LE), status text (kinds 3 and 4), headers[], body.

export const ABI_MAGIC = 0x31424b57
export const ABI_KIND_REQUEST = 1
export const ABI_KIND_RESPONSE = 2
export const ABI_KIND_RESPONSE_TEXT = 3
export const ABI_KIND_RESPONSE_MANUAL = 4

export const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function utf8ByteLength(
  value: string,
  scratch = new Uint8Array(Math.min(16 * 1024, value.length * 3)),
) {
  let size = 0
  let offset = 0
  while (offset < value.length) {
    const { read, written } = encoder.encodeInto(value.slice(offset), scratch)
    if (!read) throw new RangeError('UTF-8 scratch buffer too small')
    size += written
    offset += read
  }
  return size
}

export function decodeWireText(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

export function bodyBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return data.buffer instanceof ArrayBuffer
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)
}

export function isUnsigned(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

export function positiveInteger(value: unknown, max?: number): value is number {
  return isUnsigned(value, max) && value > 0
}

export function isU32(value: unknown): value is number {
  return isUnsigned(value, 0xffff_ffff)
}

export function positiveU32(value: unknown): value is number {
  return positiveInteger(value, 0xffff_ffff)
}

export function optionalU32(value: unknown): value is number | undefined {
  return value === undefined || isU32(value)
}

function checkUnsigned(value: number, max: number): void {
  if (!isUnsigned(value, max)) throw new RangeError('Invalid unsigned integer')
}

export class WireWriter {
  private buf: Uint8Array
  protected view: DataView
  protected pos: number

  constructor(initialSize = 256) {
    this.buf = new Uint8Array(initialSize)
    this.view = new DataView(this.buf.buffer)
    this.pos = 0
  }

  protected ensure(extra: number): void {
    const needed = this.pos + extra
    if (needed <= this.buf.byteLength) return
    let next = Math.max(1, this.buf.byteLength)
    while (next < needed) next *= 2
    this.grow(next)
  }

  private grow(next: number): void {
    const grown = new Uint8Array(next)
    grown.set(this.buf.subarray(0, this.pos))
    this.buf = grown
    this.view = new DataView(this.buf.buffer)
  }

  writeU8(v: number): void {
    checkUnsigned(v, 0xff)
    this.ensure(1)
    this.view.setUint8(this.pos, v)
    this.pos += 1
  }

  writeU16(v: number): void {
    checkUnsigned(v, 0xffff)
    this.ensure(2)
    this.view.setUint16(this.pos, v, true)
    this.pos += 2
  }

  writeU32(v: number): void {
    checkUnsigned(v, 0xffff_ffff)
    this.ensure(4)
    this.view.setUint32(this.pos, v, true)
    this.pos += 4
  }

  writeU64(v: number | bigint): void {
    if (typeof v === 'bigint') {
      if (BigInt.asUintN(64, v) !== v) throw new RangeError('Invalid unsigned integer')
    } else {
      checkUnsigned(v, Number.MAX_SAFE_INTEGER)
    }
    this.ensure(8)
    this.view.setBigUint64(this.pos, BigInt(v), true)
    this.pos += 8
  }

  writeBytes(bytes: Uint8Array): void {
    this.writeU32(bytes.byteLength)
    this.ensure(bytes.byteLength)
    this.copyBytes(bytes)
  }

  appendBytes(bytes: Uint8Array): void {
    const needed = this.pos + bytes.byteLength
    if (needed > this.buf.byteLength) this.grow(Math.max(needed, this.buf.byteLength * 2))
    this.copyBytes(bytes)
  }

  private copyBytes(bytes: Uint8Array): void {
    this.buf.set(bytes, this.pos)
    this.pos += bytes.byteLength
  }

  protected insertBytes(offset: number, bytes: Uint8Array): void {
    checkUnsigned(offset, this.pos)
    this.ensure(bytes.byteLength)
    this.buf.copyWithin(offset + bytes.byteLength, offset, this.pos)
    this.buf.set(bytes, offset)
    this.pos += bytes.byteLength
  }

  writeStr(s: string): void {
    const offset = this.pos
    this.ensure(4 + s.length)
    this.pos += 4
    let rest = s
    while (rest.length > 0) {
      const { read, written } = encoder.encodeInto(rest, this.buf.subarray(this.pos))
      this.pos += written
      if (read === rest.length) break
      rest = rest.slice(read)
      this.ensure(Math.max(4, rest.length))
    }
    this.view.setUint32(offset, this.pos - offset - 4, true)
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos)
  }

  finishWithBytes(bytes: Uint8Array): Uint8Array {
    checkUnsigned(bytes.byteLength, 0xffff_ffff)
    const needed = this.pos + 4 + bytes.byteLength
    if (needed > this.buf.byteLength) this.grow(needed)
    this.writeU32(bytes.byteLength)
    this.copyBytes(bytes)
    return this.finish()
  }
}

export class WireReader {
  private readonly bytes: Uint8Array
  private readonly protocol: string
  protected readonly view: DataView
  pos: number

  constructor(bytes: Uint8Array, protocol: 'ABI' | 'WKD1' | 'WKQ1' | 'WKR1' = 'ABI') {
    this.protocol = protocol
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.pos = 0
  }

  protected ensure(n: number): void {
    if (n > this.bytes.byteLength - this.pos) {
      throw new Error(`${this.protocol} truncated at offset ${this.pos}, needed ${n} bytes`)
    }
  }

  readU8(): number {
    this.ensure(1)
    const v = this.view.getUint8(this.pos)
    this.pos += 1
    return v
  }

  readU16(): number {
    this.ensure(2)
    const v = this.view.getUint16(this.pos, true)
    this.pos += 2
    return v
  }

  readU32(): number {
    this.ensure(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }

  readU64(): bigint {
    this.ensure(8)
    const v = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return v
  }

  readView(limit?: number): Uint8Array {
    const n = this.readU32()
    if (limit !== undefined && n > limit) throw new Error(`${this.protocol} field too large`)
    this.ensure(n)
    const out = this.bytes.subarray(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  readBytes(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.readView())
  }

  readStr(limit?: number): string {
    return decodeWireText(this.readView(limit))
  }
}

export function readerChunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return { [Symbol.asyncIterator]: () => ({ next: () => reader.read() }) }
}

class HttpWriter extends WireWriter {
  async writeBody(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    signal.throwIfAborted()
    const start = this.pos
    this.writeU32(0)
    const reader = body.getReader()
    const cancel = () => {
      void reader.cancel(signal.reason).catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      for await (const chunk of readerChunks(reader)) {
        signal.throwIfAborted()
        this.appendBytes(chunk)
      }
      signal.throwIfAborted()
    } catch (error) {
      if (!signal.aborted) void reader.cancel(error).catch(() => undefined)
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
      reader.releaseLock()
    }
    const size = this.pos - start - 4
    checkUnsigned(size, 0xffffffff)
    this.view.setUint32(start, size, true)
  }

  writeHeaders(headers: Headers): void {
    const start = this.pos
    this.writeU32(0)
    let count = 0
    headers.forEach((value, name) => {
      this.writeStr(name)
      this.writeStr(value)
      count++
    })
    this.view.setUint32(start, count, true)
  }

  writeNamedHeaders(headers: Headers, names: readonly string[]): void {
    const start = this.pos
    this.writeU32(0)
    let count = 0
    for (const name of names) {
      const value = headers.get(name)
      if (value === null) continue
      this.writeStr(name.toLowerCase())
      this.writeStr(value)
      count++
    }
    this.view.setUint32(start, count, true)
  }
}

function readHeaders(r: WireReader): Headers {
  const count = r.readU32()
  const headers = new Headers()
  for (let i = 0; i < count; i++) {
    const name = r.readStr()
    const value = r.readStr()
    headers.append(name, value)
  }
  return headers
}

/** With `names`, only those headers cross into Wasm. */
export async function encodeRequest(
  request: Request,
  headersOnly = false,
  names?: readonly string[],
): Promise<Uint8Array> {
  const url = new URL(request.url)
  const w = new HttpWriter()
  w.writeU32(ABI_MAGIC)
  w.writeU8(ABI_KIND_REQUEST)
  w.writeStr(request.method.toUpperCase())
  w.writeStr(request.url)
  w.writeStr(url.pathname)
  w.writeStr(url.search)
  if (names) w.writeNamedHeaders(request.headers, names)
  else w.writeHeaders(request.headers)
  if (!headersOnly && request.body)
    return w.finishWithBytes(new Uint8Array(await request.arrayBuffer()))
  w.writeU32(0)
  return w.finish()
}

function readResponse(bytes: Uint8Array) {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== ABI_MAGIC) {
    throw new Error(`ABI bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  if (
    kind !== ABI_KIND_RESPONSE &&
    kind !== ABI_KIND_RESPONSE_TEXT &&
    kind !== ABI_KIND_RESPONSE_MANUAL
  ) {
    throw new Error(`ABI bad kind: ${kind}`)
  }
  const status = r.readU16()
  if (status < 100 || status > 599) {
    throw new Error(`ABI invalid HTTP status: ${status}`)
  }
  const statusText = kind === ABI_KIND_RESPONSE ? undefined : r.readStr()
  const headers = readHeaders(r)
  const body = r.readView()
  if (r.pos !== bytes.byteLength) {
    throw new Error(`ABI trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  // Status codes 204, 205, and 304 must not carry a body per the Fetch specification.
  const nullBody = status === 204 || status === 205 || status === 304
  const init = {
    status,
    statusText,
    headers,
    ...(kind === ABI_KIND_RESPONSE_MANUAL && { encodeBody: 'manual' as const }),
  }
  return { body: nullBody ? null : body, init }
}

export function decodeResponse(
  bytes: Uint8Array,
  stream?: ReadableStream<Uint8Array>,
  headOnly = false,
): Response {
  const { body, init } = readResponse(bytes)
  if (headOnly) {
    if (stream) void stream.cancel().catch(() => undefined)
    return new Response(null, init)
  }
  if (stream && body?.length !== 0) throw new Error('Unexpected response stream')
  return new Response(stream ?? (body && bodyBytes(body)), init)
}

export function fixedLengthStream(length: unknown) {
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0)
    throw new TypeError('Invalid body length')
  let remaining = length
  const transform: Transformer<Uint8Array, Uint8Array> & { expectedLength: number } = {
    expectedLength: length,
    transform(chunk, controller) {
      if (chunk.byteLength > remaining) throw new TypeError('Body exceeds declared length')
      remaining -= chunk.byteLength
      controller.enqueue(chunk)
    },
    flush() {
      if (remaining !== 0) throw new TypeError('Body ended before declared length')
    },
  }
  return new TransformStream(transform)
}

export function generatedBodyStream(length: unknown) {
  return length === undefined
    ? new TransformStream<Uint8Array, Uint8Array>()
    : fixedLengthStream(length)
}

export function streamWriter(output?: WritableStream<Uint8Array>, disconnected?: () => void) {
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined
  const lock = () => {
    if (writer || !output) return writer
    const current = output.getWriter()
    writer = current
    if (disconnected)
      void current.closed.catch(() => {
        if (writer === current) disconnected()
      })
    return current
  }
  const releaseLock = () => {
    writer?.releaseLock()
    writer = undefined
  }
  let piping: { stop: AbortController; ended: Promise<void> } | undefined
  if (disconnected) lock()
  return {
    releaseLock,
    write(bytes: Uint8Array) {
      return lock()?.write(bytes)
    },
    async writeStream(input: ReadableStream<Uint8Array>) {
      if (!output) {
        void input.cancel().catch(() => undefined)
        return
      }
      releaseLock()
      try {
        const stop = new AbortController()
        const { signal } = stop
        const pipe = input.pipeTo(output, { preventClose: true, preventAbort: true, signal })
        piping = { stop, ended: pipe.catch(() => undefined) }
        await pipe
      } finally {
        piping = undefined
        if (disconnected) lock()
      }
    },
    close() {
      return lock()?.close()
    },
    async abort(reason: unknown) {
      // A running pipe holds the lock until it ends.
      piping?.stop.abort(reason)
      await piping?.ended
      await lock()?.abort(reason)
    },
  }
}

export function startResponse(bytes: Uint8Array, headOnly = false) {
  const { body, init } = readResponse(bytes)
  if (headOnly) {
    return {
      response: new Response(null, init),
      writer: streamWriter(),
    }
  }
  if (body?.length !== 0) throw new Error('Unexpected response stream')
  const raw = init.headers.get('content-length')
  const length = raw && /^\+?\d+$/u.test(raw) ? Number(raw) : undefined
  const stream = generatedBodyStream(length)
  const response = new Response(stream.readable, init)
  return { response, writer: streamWriter(stream.writable) }
}

export function decodeRequest(bytes: Uint8Array, mode: 'legacy' | 'strict' = 'legacy'): Request {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== ABI_MAGIC) {
    throw new Error(`ABI bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  if (kind !== ABI_KIND_REQUEST) {
    throw new Error(`ABI bad kind: ${kind}`)
  }
  const method = r.readStr()
  const url = r.readStr()
  r.readStr() // path (derived from url)
  r.readStr() // query (derived from url)
  const headers = readHeaders(r)
  const body = r.readView()
  if (r.pos !== bytes.byteLength) {
    throw new Error(`ABI trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  const omitBody = mode === 'legacy' && (method === 'GET' || method === 'HEAD')
  return new Request(url, {
    method,
    headers,
    body: !omitBody && body.byteLength ? bodyBytes(body) : undefined,
  })
}

export async function encodeResponse(
  response: Response,
  streamId?: number,
  statusText = response.statusText,
  encodeBody: ResponseInit['encodeBody'] = 'automatic',
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const w = new HttpWriter()
  w.writeU32(ABI_MAGIC)
  const manual = encodeBody === 'manual'
  w.writeU8(
    manual ? ABI_KIND_RESPONSE_MANUAL : statusText ? ABI_KIND_RESPONSE_TEXT : ABI_KIND_RESPONSE,
  )
  w.writeU16(response.status)
  if (manual || statusText) w.writeStr(statusText)
  w.writeHeaders(response.headers)
  if (streamId !== undefined) w.writeStr(String(streamId))
  else if (signal && response.body) {
    if (response.bodyUsed) throw new TypeError('Response body already consumed')
    await w.writeBody(response.body, signal)
  } else if (response.body) return w.finishWithBytes(new Uint8Array(await response.arrayBuffer()))
  else w.writeU32(0)
  return w.finish()
}

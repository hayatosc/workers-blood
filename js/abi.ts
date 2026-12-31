// Binary request/response wire protocol matching `pkg/workers/src/abi.blood`.
//
// Magic: 0x31424B57 ("WKB1") little-endian u32.
// Request (kind = 1): method, url, path, query, headers[], body.
// Response (kind = 2): status (u16 LE), headers[], body.

export const ABI_MAGIC = 0x31424b57
export const ABI_KIND_REQUEST = 1
export const ABI_KIND_RESPONSE = 2

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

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

  writeU16(v: number): void {
    this.ensure(2)
    this.view.setUint16(this.pos, v & 0xffff, true)
    this.pos += 2
  }

  writeU32(v: number): void {
    this.ensure(4)
    this.view.setUint32(this.pos, v >>> 0, true)
    this.pos += 4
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
      throw new Error(`ABI truncated at offset ${this.pos}, needed ${n} bytes`)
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

  readBytes(): Uint8Array<ArrayBuffer> {
    const n = this.readU32()
    this.ensure(n)
    const out = this.bytes.slice(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  readStr(): string {
    return decoder.decode(this.readBytes())
  }
}

export async function encodeRequest(request: Request): Promise<Uint8Array> {
  const url = new URL(request.url)
  const w = new WireWriter()
  w.writeU32(ABI_MAGIC)
  w.writeU8(ABI_KIND_REQUEST)
  w.writeStr(request.method.toUpperCase())
  w.writeStr(request.url)
  w.writeStr(url.pathname)
  w.writeStr(url.search)

  const headerPairs: Array<[string, string]> = []
  request.headers.forEach((value, name) => {
    headerPairs.push([name, value])
  })
  w.writeU32(headerPairs.length)
  for (const [name, value] of headerPairs) {
    w.writeStr(name)
    w.writeStr(value)
  }

  const bodyBuf = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0)
  w.writeBytes(bodyBuf)
  return w.finish()
}

export function decodeResponse(bytes: Uint8Array): Response {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== ABI_MAGIC) {
    throw new Error(`ABI bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  if (kind !== ABI_KIND_RESPONSE) {
    throw new Error(`ABI bad kind: ${kind}`)
  }
  const status = r.readU16()
  if (status < 100 || status > 599) {
    throw new Error(`ABI invalid HTTP status: ${status}`)
  }
  const headerCount = r.readU32()
  const headers = new Headers()
  for (let i = 0; i < headerCount; i++) {
    const name = r.readStr()
    const value = r.readStr()
    headers.append(name, value)
  }
  const body = r.readBytes()
  if (r.pos !== bytes.byteLength) {
    throw new Error(`ABI trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  // Status codes 204, 205, and 304 must not carry a body per the Fetch specification.
  const nullBody = status === 204 || status === 205 || status === 304
  return new Response(nullBody ? null : body, { status, headers })
}

export function decodeRequest(bytes: Uint8Array): Request {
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
  const headerCount = r.readU32()
  const headers = new Headers()
  for (let i = 0; i < headerCount; i++) {
    const name = r.readStr()
    const value = r.readStr()
    headers.append(name, value)
  }
  const body = r.readBytes()
  if (r.pos !== bytes.byteLength) {
    throw new Error(`ABI trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  const hasBody = method !== 'GET' && method !== 'HEAD' && body.byteLength > 0
  return new Request(url, { method, headers, body: hasBody ? body : undefined })
}

export async function encodeResponse(response: Response): Promise<Uint8Array> {
  const w = new WireWriter()
  w.writeU32(ABI_MAGIC)
  w.writeU8(ABI_KIND_RESPONSE)
  w.writeU16(response.status)

  const headerPairs: Array<[string, string]> = []
  response.headers.forEach((value, name) => {
    headerPairs.push([name, value])
  })
  w.writeU32(headerPairs.length)
  for (const [name, value] of headerPairs) {
    w.writeStr(name)
    w.writeStr(value)
  }

  const bodyBuf = response.body ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array(0)
  w.writeBytes(bodyBuf)
  return w.finish()
}

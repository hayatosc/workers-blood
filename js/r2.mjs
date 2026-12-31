// Binary R2 wire protocol and Cloudflare R2 binding adapter matching `pkg/workers/src/r2_wire.blood`.
//
// Magic: 0x31524B57 ("WKR1") little-endian u32.

export const R2_ABI_MAGIC = 0x31524b57

export const R2_OP_GET = 1
export const R2_OP_HEAD = 2
export const R2_OP_PUT = 3
export const R2_OP_DELETE = 4
export const R2_OP_LIST = 5
export const R2_OP_CREATE_MULTIPART = 6
export const R2_OP_UPLOAD_PART = 7
export const R2_OP_COMPLETE_MULTIPART = 8
export const R2_OP_ABORT_MULTIPART = 9

export const R2_COND_NONE = 0
export const R2_COND_ETAG_MATCHES = 1
export const R2_COND_ETAG_DOES_NOT_MATCH = 2

export const R2_RES_OK_EMPTY = 0
export const R2_RES_NOT_FOUND = 1
export const R2_RES_OK_HEAD = 2
export const R2_RES_OK_OBJECT = 3
export const R2_RES_OK_KEYS = 4
export const R2_RES_OK_UPLOAD_ID = 5
export const R2_RES_OK_PART = 6
export const R2_RES_ERR_PRECONDITION_FAILED = 10
export const R2_RES_ERR_UPLOAD_NOT_FOUND = 11
export const R2_RES_ERR_HOST = 12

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

  writeU16(v) {
    this.ensure(2)
    this.view.setUint16(this.pos, v & 0xffff, true)
    this.pos += 2
  }

  writeU32(v) {
    this.ensure(4)
    this.view.setUint32(this.pos, v >>> 0, true)
    this.pos += 4
  }

  writeU64(v) {
    this.ensure(8)
    this.view.setBigUint64(this.pos, BigInt(v), true)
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

  writeOptStr(s) {
    if (s === null || s === undefined) {
      this.writeU8(0)
    } else {
      this.writeU8(1)
      this.writeStr(s)
    }
  }

  writeHead(head) {
    this.writeStr(head.key)
    this.writeU64(head.size)
    this.writeStr(head.etag)
    this.writeOptStr(head.contentType)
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
      throw new Error(`WKR1 truncated at offset ${this.pos}, needed ${n} bytes`)
    }
  }

  readU8() {
    this.ensure(1)
    const v = this.view.getUint8(this.pos)
    this.pos += 1
    return v
  }

  readU16() {
    this.ensure(2)
    const v = this.view.getUint16(this.pos, true)
    this.pos += 2
    return v
  }

  readU32() {
    this.ensure(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }

  readBytes() {
    const n = this.readU32()
    this.ensure(n)
    const out = this.bytes.slice(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  readStr() {
    return decoder.decode(this.readBytes())
  }

  readOptStr() {
    return this.readU8() === 1 ? this.readStr() : null
  }

  readCondition() {
    const tag = this.readU8()
    if (tag === R2_COND_NONE) return { kind: 'none' }
    if (tag === R2_COND_ETAG_MATCHES) return { kind: 'etagMatches', etag: this.readStr() }
    if (tag === R2_COND_ETAG_DOES_NOT_MATCH) return { kind: 'etagDoesNotMatch', etag: this.readStr() }
    throw new Error(`WKR1 unknown condition tag: ${tag}`)
  }
}

function toR2OnlyIf(cond) {
  if (cond.kind === 'etagMatches') return { etagMatches: cond.etag }
  if (cond.kind === 'etagDoesNotMatch') return { etagDoesNotMatch: cond.etag }
  return undefined
}

function toHead(obj) {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    contentType: obj.httpMetadata?.contentType ?? null,
  }
}

function responseHeader(status) {
  const w = new WireWriter()
  w.writeU32(R2_ABI_MAGIC)
  w.writeU8(status)
  return w
}

export function encodeR2Error(status, message) {
  const w = responseHeader(status)
  w.writeStr(String(message ?? ''))
  return w.finish()
}

export function decodeR2Request(bytes) {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== R2_ABI_MAGIC) throw new Error(`WKR1 bad magic: 0x${magic.toString(16)}`)
  const op = r.readU8()
  switch (op) {
    case R2_OP_GET:
      return { op, key: r.readStr(), onlyIf: r.readCondition() }
    case R2_OP_HEAD:
      return { op, key: r.readStr() }
    case R2_OP_PUT:
      return {
        op,
        key: r.readStr(),
        contentType: r.readOptStr(),
        onlyIf: r.readCondition(),
        body: r.readBytes(),
      }
    case R2_OP_DELETE:
      return { op, key: r.readStr() }
    case R2_OP_LIST:
      return { op, prefix: r.readStr() }
    case R2_OP_CREATE_MULTIPART:
      return { op, key: r.readStr(), contentType: r.readOptStr() }
    case R2_OP_UPLOAD_PART:
      return {
        op,
        key: r.readStr(),
        uploadId: r.readStr(),
        partNumber: r.readU16(),
        body: r.readBytes(),
      }
    case R2_OP_COMPLETE_MULTIPART: {
      const key = r.readStr()
      const uploadId = r.readStr()
      const count = r.readU32()
      const parts = []
      for (let i = 0; i < count; i++) {
        parts.push({ partNumber: r.readU16(), etag: r.readStr() })
      }
      return { op, key, uploadId, parts }
    }
    case R2_OP_ABORT_MULTIPART:
      return { op, key: r.readStr(), uploadId: r.readStr() }
    default:
      throw new Error(`WKR1 unknown op: ${op}`)
  }
}

export async function runR2(bucket, reqBytes) {
  let req
  try {
    req = decodeR2Request(reqBytes)
  } catch (err) {
    return encodeR2Error(R2_RES_ERR_HOST, err?.message ?? String(err))
  }

  try {
    switch (req.op) {
      case R2_OP_GET: {
        const onlyIf = toR2OnlyIf(req.onlyIf)
        const obj = await bucket.get(req.key, onlyIf ? { onlyIf } : undefined)
        if (!obj) return responseHeader(R2_RES_NOT_FOUND).finish()
        // In Cloudflare R2, conditional get returns an R2Object without `.arrayBuffer` when precondition fails.
        if (typeof obj.arrayBuffer !== 'function') {
          return encodeR2Error(R2_RES_ERR_PRECONDITION_FAILED, 'etag condition not satisfied')
        }
        const body = new Uint8Array(await obj.arrayBuffer())
        const w = responseHeader(R2_RES_OK_OBJECT)
        w.writeHead(toHead(obj))
        w.writeBytes(body)
        return w.finish()
      }
      case R2_OP_HEAD: {
        const obj = await bucket.head(req.key)
        if (!obj) return responseHeader(R2_RES_NOT_FOUND).finish()
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_PUT: {
        const opts = {}
        const onlyIf = toR2OnlyIf(req.onlyIf)
        if (onlyIf) opts.onlyIf = onlyIf
        if (req.contentType) opts.httpMetadata = { contentType: req.contentType }
        const obj = await bucket.put(req.key, req.body, Object.keys(opts).length > 0 ? opts : undefined)
        if (!obj) {
          return encodeR2Error(R2_RES_ERR_PRECONDITION_FAILED, 'etag condition not satisfied')
        }
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_DELETE: {
        await bucket.delete(req.key)
        return responseHeader(R2_RES_OK_EMPTY).finish()
      }
      case R2_OP_LIST: {
        const listed = await bucket.list(req.prefix ? { prefix: req.prefix } : undefined)
        const keys = (listed?.objects ?? []).map((o) => o.key)
        const w = responseHeader(R2_RES_OK_KEYS)
        w.writeU32(keys.length)
        for (const k of keys) w.writeStr(k)
        return w.finish()
      }
      case R2_OP_CREATE_MULTIPART: {
        const opts = req.contentType ? { httpMetadata: { contentType: req.contentType } } : undefined
        const upload = await bucket.createMultipartUpload(req.key, opts)
        const w = responseHeader(R2_RES_OK_UPLOAD_ID)
        w.writeStr(upload.uploadId)
        return w.finish()
      }
      case R2_OP_UPLOAD_PART: {
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        const part = await upload.uploadPart(req.partNumber, req.body)
        const w = responseHeader(R2_RES_OK_PART)
        w.writeU16(part.partNumber)
        w.writeStr(part.etag)
        return w.finish()
      }
      case R2_OP_COMPLETE_MULTIPART: {
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        const obj = await upload.complete(req.parts)
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_ABORT_MULTIPART: {
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        await upload.abort()
        return responseHeader(R2_RES_OK_EMPTY).finish()
      }
      default:
        return encodeR2Error(R2_RES_ERR_HOST, `unsupported op: ${req.op}`)
    }
  } catch (err) {
    const msg = err?.message ?? String(err)
    if (/precondition/i.test(msg)) {
      return encodeR2Error(R2_RES_ERR_PRECONDITION_FAILED, msg)
    }
    if (/no such upload|upload.*not found|10024/i.test(msg)) {
      return encodeR2Error(R2_RES_ERR_UPLOAD_NOT_FOUND, msg)
    }
    return encodeR2Error(R2_RES_ERR_HOST, msg)
  }
}

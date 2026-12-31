import { decodeWireText } from './abi.ts'
import { binding, isRecord, json, type Invocation } from './invocation.ts'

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

export type R2Condition =
  | { kind: 'none' }
  | { kind: 'etagMatches'; etag: string }
  | { kind: 'etagDoesNotMatch'; etag: string }

export interface R2HeadLike {
  key: string
  size: number
  etag: string
  httpMetadata?: { contentType?: string }
}

export interface R2ObjectLike extends R2HeadLike {
  arrayBuffer?: () => Promise<ArrayBuffer>
}

export interface R2MultipartUploadLike {
  uploadId: string
  uploadPart(partNumber: number, value: Uint8Array): Promise<{ partNumber: number; etag: string }>
  complete(uploadedParts: Array<{ partNumber: number; etag: string }>): Promise<R2HeadLike>
  abort(): Promise<void>
}

export interface R2BucketLike {
  get?(key: string, opts?: { onlyIf?: Record<string, string> }): Promise<R2ObjectLike | null>
  head?(key: string): Promise<R2HeadLike | null>
  put?(
    key: string,
    value: Uint8Array,
    opts?: { onlyIf?: Record<string, string>; httpMetadata?: { contentType: string } },
  ): Promise<R2HeadLike | null>
  delete?(key: string): Promise<void>
  list?(opts?: { prefix?: string; cursor?: string }): Promise<{
    objects: Array<{ key: string }>
    truncated: boolean
    cursor?: string
  }>
  createMultipartUpload?(
    key: string,
    opts?: { httpMetadata?: { contentType: string } },
  ): Promise<R2MultipartUploadLike>
  resumeMultipartUpload?(key: string, uploadId: string): R2MultipartUploadLike
}

export type R2Request =
  | { op: typeof R2_OP_GET; key: string; onlyIf: R2Condition }
  | { op: typeof R2_OP_HEAD; key: string }
  | {
      op: typeof R2_OP_PUT
      key: string
      contentType: string | null
      onlyIf: R2Condition
      body: Uint8Array
    }
  | { op: typeof R2_OP_DELETE; key: string }
  | { op: typeof R2_OP_LIST; prefix: string }
  | { op: typeof R2_OP_CREATE_MULTIPART; key: string; contentType: string | null }
  | {
      op: typeof R2_OP_UPLOAD_PART
      key: string
      uploadId: string
      partNumber: number
      body: Uint8Array
    }
  | {
      op: typeof R2_OP_COMPLETE_MULTIPART
      key: string
      uploadId: string
      parts: Array<{ partNumber: number; etag: string }>
    }
  | { op: typeof R2_OP_ABORT_MULTIPART; key: string; uploadId: string }

interface EncodedHead {
  key: string
  size: number
  etag: string
  contentType: string | null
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

  writeU64(v: number | bigint): void {
    this.ensure(8)
    this.view.setBigUint64(this.pos, BigInt(v), true)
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

  writeOptStr(s: string | null | undefined): void {
    if (s === null || s === undefined) {
      this.writeU8(0)
    } else {
      this.writeU8(1)
      this.writeStr(s)
    }
  }

  writeHead(head: EncodedHead): void {
    this.writeStr(head.key)
    this.writeU64(head.size)
    this.writeStr(head.etag)
    this.writeOptStr(head.contentType)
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
      throw new Error(`WKR1 truncated at offset ${this.pos}, needed ${n} bytes`)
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

  readBytes(): Uint8Array {
    const n = this.readU32()
    this.ensure(n)
    const out = this.bytes.slice(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  readStr(): string {
    return decodeWireText(this.readBytes())
  }

  readOptStr(): string | null {
    const tag = this.readU8()
    if (tag === 0) return null
    if (tag !== 1) throw new Error('Invalid WKR1 optional string tag')
    return this.readStr()
  }

  readCondition(): R2Condition {
    const tag = this.readU8()
    if (tag === R2_COND_NONE) return { kind: 'none' }
    if (tag === R2_COND_ETAG_MATCHES) return { kind: 'etagMatches', etag: this.readStr() }
    if (tag === R2_COND_ETAG_DOES_NOT_MATCH)
      return { kind: 'etagDoesNotMatch', etag: this.readStr() }
    throw new Error(`WKR1 unknown condition tag: ${tag}`)
  }
}

function toR2OnlyIf(cond: R2Condition): Record<string, string> | undefined {
  if (cond.kind === 'etagMatches') return { etagMatches: cond.etag }
  if (cond.kind === 'etagDoesNotMatch') return { etagDoesNotMatch: cond.etag }
  return undefined
}

function toHead(obj: R2HeadLike): EncodedHead {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    contentType: obj.httpMetadata?.contentType ?? null,
  }
}

function responseHeader(status: number): WireWriter {
  const w = new WireWriter()
  w.writeU32(R2_ABI_MAGIC)
  w.writeU8(status)
  return w
}

export function encodeR2Error(status: number, message: unknown): Uint8Array {
  const w = responseHeader(status)
  const text =
    typeof message === 'string'
      ? message
      : message instanceof Error
        ? message.message
        : message === null || message === undefined
          ? ''
          : JSON.stringify(message)
  w.writeStr(text)
  return w.finish()
}

export function decodeR2Request(bytes: Uint8Array): R2Request {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== R2_ABI_MAGIC) throw new Error(`WKR1 bad magic: 0x${magic.toString(16)}`)
  const request = readR2Request(r)
  if (r.pos !== bytes.byteLength) throw new Error('Trailing WKR1 bytes')
  return request
}

function readR2Request(r: WireReader): R2Request {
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
      const parts: Array<{ partNumber: number; etag: string }> = []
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

async function listKeys(
  list: NonNullable<R2BucketLike['list']>,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = []
  const seen = new Set<string>()
  const readPage = async (cursor?: string): Promise<void> => {
    const page = await list({ ...(prefix && { prefix }), ...(cursor && { cursor }) })
    if (!Array.isArray(page.objects) || typeof page.truncated !== 'boolean') {
      throw new TypeError('Invalid R2 list response')
    }
    for (const object of page.objects) keys.push(objectKey(object.key))
    if (!page.truncated) return
    const next = page.cursor
    if (typeof next !== 'string' || !next || seen.has(next)) {
      throw new TypeError('Missing or repeated R2 list cursor')
    }
    seen.add(next)
    return readPage(next)
  }
  await readPage()
  return keys
}

export async function runR2(bucket: R2BucketLike, reqBytes: Uint8Array): Promise<Uint8Array> {
  let req: R2Request
  try {
    req = decodeR2Request(reqBytes)
  } catch (err) {
    return encodeR2Error(R2_RES_ERR_HOST, err instanceof Error ? err.message : String(err))
  }

  try {
    switch (req.op) {
      case R2_OP_GET: {
        if (!bucket.get) return encodeR2Error(R2_RES_ERR_HOST, 'bucket.get unavailable')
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
        if (!bucket.head) return encodeR2Error(R2_RES_ERR_HOST, 'bucket.head unavailable')
        const obj = await bucket.head(req.key)
        if (!obj) return responseHeader(R2_RES_NOT_FOUND).finish()
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_PUT: {
        if (!bucket.put) return encodeR2Error(R2_RES_ERR_HOST, 'bucket.put unavailable')
        const opts: { onlyIf?: Record<string, string>; httpMetadata?: { contentType: string } } = {}
        const onlyIf = toR2OnlyIf(req.onlyIf)
        if (onlyIf) opts.onlyIf = onlyIf
        if (req.contentType) opts.httpMetadata = { contentType: req.contentType }
        const obj = await bucket.put(
          req.key,
          req.body,
          Object.keys(opts).length > 0 ? opts : undefined,
        )
        if (!obj) {
          return encodeR2Error(R2_RES_ERR_PRECONDITION_FAILED, 'etag condition not satisfied')
        }
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_DELETE: {
        if (!bucket.delete) return encodeR2Error(R2_RES_ERR_HOST, 'bucket.delete unavailable')
        await bucket.delete(req.key)
        return responseHeader(R2_RES_OK_EMPTY).finish()
      }
      case R2_OP_LIST: {
        if (!bucket.list) return encodeR2Error(R2_RES_ERR_HOST, 'bucket.list unavailable')
        const keys = await listKeys(bucket.list.bind(bucket), req.prefix)
        const w = responseHeader(R2_RES_OK_KEYS)
        w.writeU32(keys.length)
        for (const k of keys) w.writeStr(k)
        return w.finish()
      }
      case R2_OP_CREATE_MULTIPART: {
        if (!bucket.createMultipartUpload) {
          return encodeR2Error(R2_RES_ERR_HOST, 'bucket.createMultipartUpload unavailable')
        }
        const opts = req.contentType
          ? { httpMetadata: { contentType: req.contentType } }
          : undefined
        const upload = await bucket.createMultipartUpload(req.key, opts)
        const w = responseHeader(R2_RES_OK_UPLOAD_ID)
        w.writeStr(upload.uploadId)
        return w.finish()
      }
      case R2_OP_UPLOAD_PART: {
        if (!bucket.resumeMultipartUpload) {
          return encodeR2Error(R2_RES_ERR_HOST, 'bucket.resumeMultipartUpload unavailable')
        }
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        const part = await upload.uploadPart(req.partNumber, req.body)
        const w = responseHeader(R2_RES_OK_PART)
        w.writeU16(part.partNumber)
        w.writeStr(part.etag)
        return w.finish()
      }
      case R2_OP_COMPLETE_MULTIPART: {
        if (!bucket.resumeMultipartUpload) {
          return encodeR2Error(R2_RES_ERR_HOST, 'bucket.resumeMultipartUpload unavailable')
        }
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        const obj = await upload.complete(req.parts)
        const w = responseHeader(R2_RES_OK_HEAD)
        w.writeHead(toHead(obj))
        return w.finish()
      }
      case R2_OP_ABORT_MULTIPART: {
        if (!bucket.resumeMultipartUpload) {
          return encodeR2Error(R2_RES_ERR_HOST, 'bucket.resumeMultipartUpload unavailable')
        }
        const upload = bucket.resumeMultipartUpload(req.key, req.uploadId)
        await upload.abort()
        return responseHeader(R2_RES_OK_EMPTY).finish()
      }
      default:
        return encodeR2Error(R2_RES_ERR_HOST, 'unsupported R2 op')
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/precondition/i.test(msg)) {
      return encodeR2Error(R2_RES_ERR_PRECONDITION_FAILED, msg)
    }
    if (/no such upload|upload.*not found|10024/i.test(msg)) {
      return encodeR2Error(R2_RES_ERR_UPLOAD_NOT_FOUND, msg)
    }
    return encodeR2Error(R2_RES_ERR_HOST, msg)
  }
}

function isBucketMethod(value: unknown): value is (...args: unknown[]) => Promise<unknown> {
  return typeof value === 'function'
}

function isObjectBody(
  value: unknown,
): value is { body: ReadableStream<Uint8Array>; range?: unknown } {
  return isRecord(value) && value.body instanceof ReadableStream
}

function optionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new TypeError('Invalid R2 string')
  return value
}

function customMetadata(value: unknown) {
  if (value === null || value === undefined) return {}
  if (
    !isRecord(value) ||
    Array.isArray(value) ||
    Object.values(value).some((v) => typeof v !== 'string')
  ) {
    throw new TypeError('Invalid R2 custom metadata')
  }
  return value
}

function milliseconds(value: unknown) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('Invalid R2 date')
  }
  return value.getTime()
}

function objectMetadata(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.key !== 'string' ||
    typeof value.version !== 'string' ||
    typeof value.etag !== 'string' ||
    typeof value.httpEtag !== 'string' ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  ) {
    throw new TypeError('Invalid R2 object')
  }
  const http = value.httpMetadata ?? {}
  if (!isRecord(http)) throw new TypeError('Invalid R2 HTTP metadata')
  return {
    key: value.key,
    version: value.version,
    size: value.size,
    etag: value.etag,
    http_etag: value.httpEtag,
    uploaded_ms: milliseconds(value.uploaded),
    http_metadata: {
      content_type: optionalString(http.contentType),
      content_language: optionalString(http.contentLanguage),
      content_disposition: optionalString(http.contentDisposition),
      content_encoding: optionalString(http.contentEncoding),
      cache_control: optionalString(http.cacheControl),
      cache_expiry_ms:
        http.cacheExpiry === undefined || http.cacheExpiry === null
          ? null
          : milliseconds(http.cacheExpiry),
    },
    custom_metadata: customMetadata(value.customMetadata),
  }
}

function r2Date(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > 8.64e15) {
    throw new TypeError('Invalid R2 date')
  }
  return new Date(value)
}

function conditional(value: unknown) {
  if (!isRecord(value)) throw new TypeError('Invalid R2 condition')
  const etagMatches = optionalString(value.etag_matches)
  const etagDoesNotMatch = optionalString(value.etag_does_not_match)
  const before = value.uploaded_before_ms
  const after = value.uploaded_after_ms
  return {
    ...(etagMatches !== null && { etagMatches }),
    ...(etagDoesNotMatch !== null && { etagDoesNotMatch }),
    ...(before !== null && before !== undefined && { uploadedBefore: r2Date(before) }),
    ...(after !== null && after !== undefined && { uploadedAfter: r2Date(after) }),
  }
}

function byteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function requestedRange(value: unknown) {
  if (!isRecord(value)) return null
  const { offset = null, length = null, suffix = null, header = null } = value
  if (header !== null) {
    if (typeof header !== 'string' || offset !== null || length !== null || suffix !== null)
      return null
    return new Headers({ range: header })
  }
  if (suffix !== null) {
    if (offset !== null || length !== null || !byteCount(suffix) || !suffix) return null
    return { suffix }
  }
  if (offset !== null && !byteCount(offset)) return null
  if (length !== null && (!byteCount(length) || !length)) return null
  if (length === null && offset === null) return null
  return { ...(offset !== null && { offset }), ...(length !== null && { length }) }
}

function unsatisfiedRangeHeader(headers: Headers, size: number) {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(headers.get('range') ?? '')
  if (!match) return false
  const start = Number(match[1])
  return start >= size && (!match[2] || start <= Number(match[2]))
}

function returnedRange(value: unknown, size: number) {
  if (value === undefined || value === null) return null
  if (
    !isRecord(value) ||
    !byteCount(value.offset) ||
    !byteCount(value.length) ||
    value.length > size - value.offset
  ) {
    throw new TypeError('Invalid R2 returned range')
  }
  return { offset: value.offset, length: value.length }
}

function putOptions(options: unknown) {
  if (!isRecord(options) || !isRecord(options.http_metadata))
    throw new TypeError('Invalid R2 put options')
  const http = options.http_metadata
  const fields = {
    contentType: optionalString(http.content_type),
    contentLanguage: optionalString(http.content_language),
    contentDisposition: optionalString(http.content_disposition),
    contentEncoding: optionalString(http.content_encoding),
    cacheControl: optionalString(http.cache_control),
  }
  const httpMetadata: Record<string, string | Date> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value) httpMetadata[key] = value
  }
  const expiry = http.cache_expiry_ms
  if (expiry !== null && expiry !== undefined) {
    httpMetadata.cacheExpiry = r2Date(expiry)
  }
  const md5 = optionalString(options.md5)
  return {
    ...(Object.keys(httpMetadata).length && { httpMetadata }),
    customMetadata: customMetadata(options.custom_metadata),
    ...(md5 && { md5 }),
  }
}

function listOptions(options: unknown) {
  if (!isRecord(options)) throw new TypeError('Invalid R2 list options')
  const prefix = optionalString(options.prefix)
  const delimiter = optionalString(options.delimiter)
  const cursor = optionalString(options.cursor)
  const { limit } = options
  if (
    limit !== null &&
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1000)
  ) {
    throw new TypeError('Invalid R2 list limit')
  }
  return {
    include: ['httpMetadata', 'customMetadata'],
    ...(prefix && { prefix }),
    ...(delimiter && { delimiter }),
    ...(cursor && { cursor }),
    ...(limit && { limit }),
  }
}

function objectKey(key: unknown): string {
  if (typeof key !== 'string' || !key || encoder.encode(key).length > 1024)
    throw new TypeError('Invalid R2 key')
  return key
}

async function putObject(
  ctx: Invocation,
  args: Record<string, unknown>,
  value: Uint8Array | ReadableStream<Uint8Array>,
  guarded: boolean,
) {
  let stored = false
  try {
    const bucket = binding(ctx.env, args.binding)
    if (!isRecord(bucket) || !isBucketMethod(bucket.put)) throw new TypeError('Invalid R2 bucket')
    const key = objectKey(args.key)
    const options = putOptions(args.options)
    const onlyIf = guarded ? conditional(args.only_if) : undefined
    if (onlyIf && !Object.keys(onlyIf).length) throw new TypeError('Empty R2 condition')
    const head = await bucket.put(key, value, onlyIf ? { ...options, onlyIf } : options)
    if (onlyIf && head === null) return json(null)
    const result = json(objectMetadata(head))
    stored = true
    return result
  } finally {
    if (!stored && value instanceof ReadableStream && !value.locked) {
      await value.cancel().catch(() => undefined)
    }
  }
}

export async function runR2Call(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'r2.putStream' || op === 'r2.putStreamIf') {
    if (!byteCount(args.stream) || !args.stream || body.byteLength !== 0) {
      throw new TypeError('Invalid R2 upload stream')
    }
    return putObject(ctx, args, ctx.streams.take(args.stream), op === 'r2.putStreamIf')
  }
  if (op === 'r2.put' || op === 'r2.putIf') {
    return putObject(ctx, args, body, op === 'r2.putIf')
  }
  const bucket = binding(ctx.env, args.binding)
  if (!isRecord(bucket)) throw new TypeError('Invalid R2 bucket')
  if (op === 'r2.open') {
    if (!isBucketMethod(bucket.head)) throw new TypeError('Invalid R2 bucket')
    return json(true)
  }
  if (op === 'r2.list') {
    if (!isBucketMethod(bucket.list)) throw new TypeError('Invalid R2 bucket')
    const options = listOptions(args.options)
    const page = await bucket.list(options)
    if (
      !isRecord(page) ||
      !Array.isArray(page.objects) ||
      typeof page.truncated !== 'boolean' ||
      !Array.isArray(page.delimitedPrefixes) ||
      page.delimitedPrefixes.some((p) => typeof p !== 'string')
    ) {
      throw new TypeError('Invalid R2 list result')
    }
    const cursor = optionalString(page.cursor)
    if (page.truncated && (!cursor || cursor === options.cursor)) {
      throw new TypeError('Missing or repeated R2 list cursor')
    }
    return json({
      objects: page.objects.map(objectMetadata),
      truncated: page.truncated,
      cursor,
      delimited_prefixes: page.delimitedPrefixes,
    })
  }
  if (op === 'r2.deleteMany') {
    if (!Array.isArray(args.keys) || args.keys.length > 1000)
      throw new TypeError('Invalid R2 delete batch')
    if (!isBucketMethod(bucket.delete)) throw new TypeError('Invalid R2 bucket')
    const keys = args.keys.map(objectKey)
    if (keys.length) await bucket.delete(keys)
    return json(true)
  }
  const key = objectKey(args.key)
  switch (op) {
    case 'r2.head': {
      if (!isBucketMethod(bucket.head)) throw new TypeError('Invalid R2 bucket')
      const head = await bucket.head(key)
      return json(head === null ? null : objectMetadata(head))
    }
    case 'r2.get': {
      if (!isBucketMethod(bucket.get)) throw new TypeError('Invalid R2 bucket')
      const options = args.options
      if (options !== undefined && !isRecord(options)) throw new TypeError('Invalid R2 get options')
      const onlyIf =
        options?.only_if === undefined || options.only_if === null
          ? undefined
          : conditional(options.only_if)
      const range =
        options?.range === undefined || options.range === null
          ? undefined
          : requestedRange(options.range)
      if (range === null) return json('invalid_range')
      let obj: unknown
      try {
        obj =
          options === undefined
            ? await bucket.get(key)
            : await bucket.get(key, { ...(onlyIf && { onlyIf }), ...(range && { range }) })
      } catch (error) {
        if (range && error instanceof Error && error.message.endsWith('(10039)'))
          return json('invalid_range')
        throw error
      }
      if (obj === null) return json(null)
      if (onlyIf && isRecord(obj) && obj.body === undefined)
        return json({ metadata: objectMetadata(obj), body: null, range: null })
      if (!isObjectBody(obj) || obj.body.locked) throw new TypeError('Invalid R2 body')
      let stream: { id: number } | undefined
      try {
        const metadata = objectMetadata(obj)
        const actual = returnedRange(obj.range, metadata.size)
        if (range instanceof Headers && unsatisfiedRangeHeader(range, metadata.size)) {
          return json('invalid_range')
        }
        stream = ctx.streams.add(obj.body)
        return json({ metadata, body: stream, ...(options && { range: actual }) })
      } finally {
        if (!stream) await obj.body.cancel().catch(() => undefined)
      }
    }
    case 'r2.delete':
      if (!isBucketMethod(bucket.delete)) throw new TypeError('Invalid R2 bucket')
      await bucket.delete(key)
      return json(true)
    default:
      throw new TypeError(`Unknown R2 operation: ${op}`)
  }
}

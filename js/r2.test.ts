import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { WireReader, WireWriter } from './abi.ts'
import { Invocation, MissingBinding, json } from './invocation.ts'
import {
  R2_ABI_MAGIC,
  R2_COND_ETAG_DOES_NOT_MATCH,
  R2_COND_ETAG_MATCHES,
  R2_COND_NONE,
  R2_KEY_MAX_BYTES,
  R2_MAX_PART_NUMBER,
  R2_OP_ABORT_MULTIPART,
  R2_OP_COMPLETE_MULTIPART,
  R2_OP_CREATE_MULTIPART,
  R2_OP_DELETE,
  R2_OP_GET,
  R2_OP_HEAD,
  R2_OP_LIST,
  R2_OP_PUT,
  R2_OP_UPLOAD_PART,
  R2_OP_UPLOAD_PART_STREAM,
  R2_RES_ERR_HOST,
  R2_RES_ERR_PRECONDITION_FAILED,
  R2_RES_ERR_UPLOAD_NOT_FOUND,
  R2_RES_NOT_FOUND,
  R2_RES_OK_EMPTY,
  R2_RES_OK_HEAD,
  R2_RES_OK_KEYS,
  R2_RES_OK_OBJECT,
  R2_RES_OK_PART,
  R2_RES_OK_UPLOAD_ID,
  type R2BucketLike,
  type R2MultipartUploadLike,
  decodeR2Request,
  runR2,
  runR2Call,
} from './r2.ts'

function streamPartFrame(stream: number, part = 2) {
  const frame = new WireWriter()
  frame.writeU32(R2_ABI_MAGIC)
  frame.writeU8(R2_OP_UPLOAD_PART_STREAM)
  frame.writeStr('茶')
  frame.writeStr('upload')
  frame.writeU16(part)
  frame.writeU32(stream)
  return frame.finish()
}

function completionFrame(parts: number[], etag = 'tag'): Uint8Array {
  const w = new WireWriter()
  w.writeU32(R2_ABI_MAGIC)
  w.writeU8(R2_OP_COMPLETE_MULTIPART)
  w.writeStr('é'.repeat(512))
  w.writeStr('upload')
  w.writeU32(parts.length)
  for (const number of parts) {
    w.writeU16(number)
    w.writeStr(etag)
  }
  return w.finish()
}

describe('WKR1 R2 wire protocol', () => {
  it('stays in sync with Blood R2 limits and WKR1 constants', () => {
    const src = ['r2', 'r2_wire']
      .map((name) =>
        readFileSync(new URL(`../pkg/workers/src/${name}.blood`, import.meta.url), 'utf8'),
      )
      .join('\n')
    const parseHex = (name: string): number => {
      const m = src.match(new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*0x([0-9A-Fa-f_]+)u\\d+`))
      if (!m) throw new Error(`missing ${name}`)
      return Number.parseInt(m[1].replaceAll('_', ''), 16)
    }
    const parseDec = (name: string): number => {
      const m = src.match(new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*(\\d+)u\\d+`))
      if (!m) throw new Error(`missing ${name}`)
      return Number.parseInt(m[1], 10)
    }
    expect(R2_ABI_MAGIC).toBe(parseHex('R2_ABI_MAGIC'))
    expect(R2_KEY_MAX_BYTES).toBe(parseDec('R2_KEY_MAX_BYTES'))
    expect(R2_MAX_PART_NUMBER).toBe(parseDec('R2_MAX_PART_NUMBER'))
    expect(R2_OP_GET).toBe(parseDec('R2_OP_GET'))
    expect(R2_OP_HEAD).toBe(parseDec('R2_OP_HEAD'))
    expect(R2_OP_PUT).toBe(parseDec('R2_OP_PUT'))
    expect(R2_OP_DELETE).toBe(parseDec('R2_OP_DELETE'))
    expect(R2_OP_LIST).toBe(parseDec('R2_OP_LIST'))
    expect(R2_OP_CREATE_MULTIPART).toBe(parseDec('R2_OP_CREATE_MULTIPART'))
    expect(R2_OP_UPLOAD_PART).toBe(parseDec('R2_OP_UPLOAD_PART'))
    expect(R2_OP_UPLOAD_PART_STREAM).toBe(parseDec('R2_OP_UPLOAD_PART_STREAM'))
    expect(R2_OP_COMPLETE_MULTIPART).toBe(parseDec('R2_OP_COMPLETE_MULTIPART'))
    expect(R2_OP_ABORT_MULTIPART).toBe(parseDec('R2_OP_ABORT_MULTIPART'))
    expect(R2_COND_NONE).toBe(parseDec('R2_COND_NONE'))
    expect(R2_COND_ETAG_MATCHES).toBe(parseDec('R2_COND_ETAG_MATCHES'))
    expect(R2_COND_ETAG_DOES_NOT_MATCH).toBe(parseDec('R2_COND_ETAG_DOES_NOT_MATCH'))
    expect(R2_RES_OK_EMPTY).toBe(parseDec('R2_RES_OK_EMPTY'))
    expect(R2_RES_NOT_FOUND).toBe(parseDec('R2_RES_NOT_FOUND'))
    expect(R2_RES_OK_HEAD).toBe(parseDec('R2_RES_OK_HEAD'))
    expect(R2_RES_OK_OBJECT).toBe(parseDec('R2_RES_OK_OBJECT'))
    expect(R2_RES_OK_KEYS).toBe(parseDec('R2_RES_OK_KEYS'))
    expect(R2_RES_OK_UPLOAD_ID).toBe(parseDec('R2_RES_OK_UPLOAD_ID'))
    expect(R2_RES_OK_PART).toBe(parseDec('R2_RES_OK_PART'))
    expect(R2_RES_ERR_PRECONDITION_FAILED).toBe(parseDec('R2_RES_ERR_PRECONDITION_FAILED'))
    expect(R2_RES_ERR_UPLOAD_NOT_FOUND).toBe(parseDec('R2_RES_ERR_UPLOAD_NOT_FOUND'))
    expect(R2_RES_ERR_HOST).toBe(parseDec('R2_RES_ERR_HOST'))
  })

  it.each([
    new Error('No such upload'),
    new Error('NoSuchUpload'),
    Object.assign(new Error('expired'), { code: 10024 }),
  ])('returns the original upload ID for a missing multipart upload (%s)', async (error) => {
    const resumeMultipartUpload = vi.fn<() => never>(() => {
      throw error
    })
    const response = new WireReader(await runR2({ resumeMultipartUpload }, completionFrame([1])))
    expect(response.readU32()).toBe(R2_ABI_MAGIC)
    expect(response.readU8()).toBe(R2_RES_ERR_UPLOAD_NOT_FOUND)
    expect(response.readStr()).toBe('upload')
  })

  it('does not infer missing uploads from unrelated request identifiers', async () => {
    const head = vi.fn<() => never>(() => {
      throw new Error('failed to read item 10024')
    })
    const frame = new WireWriter()
    frame.writeU32(R2_ABI_MAGIC)
    frame.writeU8(R2_OP_HEAD)
    frame.writeStr('10024')
    expect((await runR2({ head }, frame.finish()))[4]).toBe(R2_RES_ERR_HOST)
  })

  it('accepts a 1024-byte key and nonconsecutive part numbers at both limits', () => {
    expect(decodeR2Request(completionFrame([1, 10000]))).toEqual({
      op: R2_OP_COMPLETE_MULTIPART,
      key: 'é'.repeat(512),
      uploadId: 'upload',
      parts: [
        { partNumber: 1, etag: 'tag' },
        { partNumber: 10000, etag: 'tag' },
      ],
    })
  })

  it.each([-1, 2 ** 53, 1.5])('never wraps or rounds a bucket size of %s', async (size) => {
    const w = new WireWriter()
    w.writeU32(R2_ABI_MAGIC)
    w.writeU8(R2_OP_HEAD)
    w.writeStr('item')
    const head = (key: string) => Promise.resolve({ key, size, etag: 'tag' })
    expect((await runR2({ head }, w.finish()))[4]).toBe(R2_RES_ERR_HOST)
  })

  it('sizes the WKR1 reply to the actual object bytes plus its metadata', async () => {
    const frame = new WireWriter()
    frame.writeU32(R2_ABI_MAGIC)
    frame.writeU8(R2_OP_GET)
    frame.writeStr('茶')
    frame.writeU8(R2_COND_NONE)
    const data = new Uint8Array(65536).fill(161)
    const get = (key: string) =>
      Promise.resolve({
        key,
        size: data.length,
        etag: 'tag',
        arrayBuffer: () => Promise.resolve(data.buffer),
      })
    const out = await runR2({ get }, frame.finish())
    expect(out[4]).toBe(R2_RES_OK_OBJECT)
    expect(out.buffer.byteLength).toBe(out.byteLength)
    expect(Buffer.compare(out.subarray(-data.length), data)).toBe(0)
  })

  it('transfers a part stream exactly once without reading or replacing it', async () => {
    const { streams } = new Invocation({})
    const source = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
    const { id } = streams.add(source)
    const frame = streamPartFrame(id)
    const uploadPart = vi
      .fn<R2MultipartUploadLike['uploadPart']>()
      .mockResolvedValue({ partNumber: 2, etag: 'tag' })
    const resumeMultipartUpload = vi.fn<(key: string, uploadId: string) => R2MultipartUploadLike>(
      () => ({
        uploadId: 'upload',
        uploadPart,
        complete: vi.fn<() => never>(),
        abort: vi.fn<() => never>(),
      }),
    )
    expect((await runR2({ resumeMultipartUpload }, frame, streams))[4]).toBe(R2_RES_OK_PART)
    expect((await runR2({ resumeMultipartUpload }, frame, streams))[4]).toBe(R2_RES_ERR_HOST)
    expect(resumeMultipartUpload).toHaveBeenCalledExactlyOnceWith('茶', 'upload')
    expect(uploadPart).toHaveBeenCalledExactlyOnceWith(2, source)
    expect(uploadPart.mock.calls[0][1]).toBe(source)
  })

  it('cancels a transferred part when the upload is rejected', async () => {
    const { streams } = new Invocation({})
    const cancel = vi.fn<() => void>()
    const { id } = streams.add(new ReadableStream<Uint8Array>({ cancel }))
    const uploadPart = vi
      .fn<R2MultipartUploadLike['uploadPart']>()
      .mockRejectedValue(new Error('busy'))
    const upload = {
      uploadId: 'upload',
      uploadPart,
      complete: vi.fn<() => never>(),
      abort: vi.fn<() => never>(),
    }
    const resumeMultipartUpload = vi.fn<() => R2MultipartUploadLike>(() => upload)
    expect((await runR2({ resumeMultipartUpload }, streamPartFrame(id), streams))[4]).toBe(
      R2_RES_ERR_HOST,
    )
    expect(uploadPart).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => streams.take(id)).toThrow('Unknown stream')
  })

  it('never narrows an oversized upload part number to the requested number', async () => {
    const w = new WireWriter()
    w.writeU32(R2_ABI_MAGIC)
    w.writeU8(R2_OP_UPLOAD_PART)
    w.writeStr('item')
    w.writeStr('upload')
    w.writeU16(1)
    w.writeBytes(Uint8Array.of(1))
    const upload = {
      uploadId: 'upload',
      uploadPart: () => Promise.resolve({ partNumber: 65537, etag: 'tag' }),
      complete: vi.fn<() => never>(),
      abort: vi.fn<() => never>(),
    }
    const result = await runR2({ resumeMultipartUpload: () => upload }, w.finish())
    expect(result[4]).toBe(R2_RES_ERR_HOST)
  })

  it('rejects extra bytes and unknown optional tags before mutating R2', async () => {
    const frame = new Uint8Array(11)
    const view = new DataView(frame.buffer)
    view.setUint32(0, R2_ABI_MAGIC, true)
    view.setUint32(5, 1, true)
    frame[9] = 97
    frame[10] = 2
    const remove = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const create = vi.fn<() => Promise<never>>()
    frame[4] = R2_OP_DELETE
    expect((await runR2({ delete: remove }, frame))[4]).toBe(R2_RES_ERR_HOST)
    frame[4] = R2_OP_CREATE_MULTIPART
    expect((await runR2({ createMultipartUpload: create }, frame))[4]).toBe(R2_RES_ERR_HOST)
    expect(remove).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it.each([R2_OP_PUT, R2_OP_UPLOAD_PART])(
    'owns the binary field of operation %i across Wasm memory growth',
    (op) => {
      const frame = new WireWriter()
      frame.writeU32(R2_ABI_MAGIC)
      frame.writeU8(op)
      frame.writeStr('key')
      if (op === R2_OP_PUT) {
        frame.writeU8(0)
        frame.writeU8(R2_COND_NONE)
      } else {
        frame.writeStr('id')
        frame.writeU16(1)
      }
      frame.writeBytes(Uint8Array.of(0, 255))
      const encoded = frame.finish()
      const memory = new WebAssembly.Memory({ initial: 1 })
      const bytes = new Uint8Array(memory.buffer, 17, encoded.length)
      bytes.set(encoded)
      const request = decodeR2Request(bytes)
      bytes.fill(0)
      memory.grow(1)
      expect(request).toMatchObject({ op, key: 'key', body: Uint8Array.of(0, 255) })
      if (!('body' in request)) throw new Error('Missing R2 body')
      expect(request.body.buffer.byteLength).toBe(2)
    },
  )

  it('keeps a zero-length object distinct from a head and an empty content type from an absent one', async () => {
    const key = 'doc.txt'
    const obj = { key, size: 0, etag: 'tag', httpMetadata: { contentType: '' } }
    const get = vi
      .fn<NonNullable<R2BucketLike['get']>>()
      .mockResolvedValue({ ...obj, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) })
    const request = new WireWriter()
    request.writeU32(R2_ABI_MAGIC)
    request.writeU8(R2_OP_GET)
    request.writeStr(key)
    request.writeU8(R2_COND_ETAG_DOES_NOT_MATCH)
    request.writeStr('old')
    const bytes = await runR2({ get }, request.finish())
    expect(get).toHaveBeenCalledExactlyOnceWith(key, { onlyIf: { etagDoesNotMatch: 'old' } })
    const reply = new WireReader(bytes, 'WKR1')
    expect(reply.readU32()).toBe(R2_ABI_MAGIC)
    expect(reply.readU8()).toBe(R2_RES_OK_OBJECT)
    expect(reply.readStr()).toBe(key)
    expect(reply.readU64()).toBe(0n)
    expect(reply.readStr()).toBe(obj.etag)
    expect(reply.readU8()).toBe(1)
    expect(reply.readStr()).toBe('')
    expect(reply.readBytes()).toHaveLength(0)
    expect(reply.pos).toBe(bytes.length)
    const headRequest = new WireWriter()
    headRequest.writeU32(R2_ABI_MAGIC)
    headRequest.writeU8(R2_OP_HEAD)
    headRequest.writeStr(key)
    const head = () => Promise.resolve({ key, size: 0, etag: obj.etag })
    const metadata = await runR2({ head }, headRequest.finish())
    const expected = new WireWriter()
    expected.writeU32(R2_ABI_MAGIC)
    expected.writeU8(R2_RES_OK_HEAD)
    expected.writeStr(key)
    expected.writeU64(0)
    expected.writeStr(obj.etag)
    expected.writeU8(0)
    expect(metadata).toEqual(expected.finish())
  })

  it('maps precondition failures from bucket.put returning null', async () => {
    const req = new WireWriter()
    req.writeU32(R2_ABI_MAGIC)
    req.writeU8(R2_OP_PUT)
    req.writeStr('doc.txt')
    req.writeU8(0)
    req.writeU8(R2_COND_ETAG_MATCHES)
    req.writeStr('stale-etag')
    const body = new TextEncoder().encode('hello')
    const put = vi.fn<NonNullable<R2BucketLike['put']>>().mockResolvedValue(null)
    const out = await runR2({ put }, req.finishWithBytes(body))
    expect(put).toHaveBeenCalledExactlyOnceWith('doc.txt', body, {
      onlyIf: { etagMatches: 'stale-etag' },
    })
    const response = new WireReader(out, 'WKR1')
    expect(response.readU32()).toBe(R2_ABI_MAGIC)
    expect(response.readU8()).toBe(R2_RES_ERR_PRECONDITION_FAILED)
  })
})

describe('R2Bucket host calls', () => {
  it('validates every key before issuing a single native multi-delete', async () => {
    const remove = vi.fn<(keys: string[]) => Promise<void>>().mockResolvedValue(undefined)
    const ctx = new Invocation({ BUCKET: { delete: remove } })
    const batch = (keys: unknown) =>
      runR2Call('r2.deleteMany', { binding: 'BUCKET', keys }, new Uint8Array(), ctx)
    const keys = Array.from({ length: 1000 }, (_, i) => `item/${i}`)
    await batch([])
    await expect(batch(['a', 1])).rejects.toThrow(TypeError)
    expect(remove).not.toHaveBeenCalled()
    await batch(keys)
    expect(remove).toHaveBeenCalledExactlyOnceWith(keys)
    expect(remove.mock.calls[0][0]).toBe(keys)
  })

  const httpMetadata = {
    contentType: 'text/plain',
    contentLanguage: 'en',
    contentDisposition: 'inline',
    contentEncoding: 'identity',
    cacheControl: 'public, max-age=3600',
    cacheExpiry: new Date(1800000000123),
  }
  const requestHttpMetadata = { ...httpMetadata, cacheExpiry: httpMetadata.cacheExpiry.getTime() }
  const customMetadata = { author: 'Ada', revision: '2' }
  const object = {
    key: 'notes/doc',
    version: 'v1',
    size: 5,
    etag: 'abc',
    httpEtag: '"abc"',
    uploaded: new Date(1700000000456),
    httpMetadata,
    customMetadata,
  }
  const metadata = {
    key: 'notes/doc',
    version: 'v1',
    size: 5,
    etag: 'abc',
    http_etag: '"abc"',
    uploaded_ms: 1700000000456,
    http_metadata: {
      content_type: 'text/plain',
      content_language: 'en',
      content_disposition: 'inline',
      content_encoding: 'identity',
      cache_control: 'public, max-age=3600',
      cache_expiry_ms: 1800000000123,
    },
    custom_metadata: customMetadata,
    checksums: {},
  }

  function fixture() {
    const bucket = {
      head: vi.fn<(key: string) => Promise<typeof object | null>>(),
      get: vi.fn<
        (
          key: string,
          options?: unknown,
        ) => Promise<
          (typeof object & { body?: ReadableStream<Uint8Array>; range?: unknown }) | null
        >
      >(),
      put: vi.fn<
        (
          key: string,
          body: Uint8Array | ReadableStream<Uint8Array>,
          options: unknown,
        ) => Promise<typeof object | null>
      >(),
      list: vi.fn<(options: unknown) => Promise<unknown>>(),
      createMultipartUpload: vi.fn<(key: string, options: unknown) => Promise<unknown>>(),
      delete: vi.fn<(key: string) => Promise<void>>(),
    }
    const ctx = new Invocation({ BUCKET: bucket })
    const call = (op: string, options?: unknown, body = new Uint8Array()) =>
      runR2Call(op, { binding: 'BUCKET', key: object.key, options }, body, ctx)
    return { bucket, ctx, call }
  }

  it('creates multipart uploads with the requested HTTP metadata, custom metadata and storage class', async () => {
    const { bucket, call } = fixture()
    bucket.createMultipartUpload.mockResolvedValue({ uploadId: 'upload/茶' })
    const options = {
      httpMetadata: requestHttpMetadata,
      customMetadata,
      storageClass: 'InfrequentAccess',
    }
    expect(await call('r2.createMultipart', options)).toEqual(json('upload/茶'))
    expect(bucket.createMultipartUpload).toHaveBeenCalledExactlyOnceWith(object.key, {
      httpMetadata,
      customMetadata,
      storageClass: 'InfrequentAccess',
    })
    await call('r2.createMultipart', {})
    expect(bucket.createMultipartUpload).toHaveBeenLastCalledWith(object.key, {
      customMetadata: {},
    })
  })

  it.each([null, {}, { uploadId: '' }, { uploadId: 4 }])(
    'rejects an unusable multipart reply %j',
    async (reply) => {
      const { bucket, call } = fixture()
      bucket.createMultipartUpload.mockResolvedValueOnce(reply)
      await expect(call('r2.createMultipart', {})).rejects.toThrow('Invalid R2 upload ID')
    },
  )

  it('opens a binding, round-trips metadata and forwards raw put bytes with MD5', async () => {
    const { bucket, call } = fixture()
    expect(await call('r2.open')).toEqual(json(true))
    const body = new TextEncoder().encode('hello')
    const md5 = '5d41402abc4b2a76b9719d911017c592'
    bucket.put.mockResolvedValue(object)
    const view = Uint8Array.of(1, ...body, 2).subarray(1, -1)
    const put = call('r2.put', { httpMetadata: requestHttpMetadata, customMetadata, md5 }, view)
    view.fill(0)
    expect(await put).toEqual(json(metadata))
    expect(bucket.put).toHaveBeenCalledWith(object.key, body, { httpMetadata, customMetadata, md5 })
    bucket.head.mockResolvedValue(object)
    expect(await call('r2.head')).toEqual(json(metadata))
    expect(bucket.head).toHaveBeenCalledWith(object.key)
    expect(await call('r2.delete')).toEqual(json(true))
    expect(bucket.delete).toHaveBeenCalledWith(object.key)
    bucket.head.mockResolvedValue(null)
    bucket.get.mockResolvedValue(null)
    expect(await call('r2.head')).toEqual(json(null))
    expect(await call('r2.get')).toEqual(json(null))
  })

  it.each([
    ['md5', 32],
    ['sha1', 40],
    ['sha256', 64],
    ['sha384', 96],
    ['sha512', 128],
  ] as const)('passes one %s digest through each buffered upload', async (algorithm, length) => {
    const { bucket, call } = fixture()
    const body = Uint8Array.of(0, 255)
    const hex = '0aBc'.repeat(length / 4)
    const checksums = { [algorithm]: hex.toLowerCase() }
    const stored = { ...object, checksums: { toJSON: () => checksums } }
    bucket.put.mockResolvedValue(stored)
    const options = { [algorithm]: hex }
    expect(await call('r2.put', options, body)).toEqual(json({ ...metadata, checksums }))
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith(object.key, body, {
      customMetadata: {},
      [algorithm]: hex,
    })
    expect(bucket.put).toHaveBeenCalledOnce()
  })

  it.each([
    { md5: 0 },
    { unknown: 'ignored' },
    { md5: 'one', sha1: 'two' },
    { httpMetadata: { contentType: 42 } },
  ])('rejects malformed write fields before calling R2 %#', async (options) => {
    const { call, bucket } = fixture()
    await expect(call('r2.put', options)).rejects.toThrow(TypeError)
    expect(bucket.put).not.toHaveBeenCalled()
  })

  it('does not pass a whole-object checksum to multipart creation', async () => {
    const { call, bucket } = fixture()
    await expect(call('r2.createMultipart', { md5: 'a'.repeat(32) })).rejects.toThrow(TypeError)
    expect(bucket.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('preserves multiple stored checksums including short historical digests', async () => {
    const { bucket, call } = fixture()
    const checksums = { md5: '01'.repeat(8), sha256: 'ab'.repeat(32) }
    const stored = { ...object, checksums: { toJSON: () => checksums } }
    bucket.head.mockResolvedValue(stored)
    expect(await call('r2.head')).toEqual(json({ ...metadata, checksums }))
  })

  it.each([
    null,
    {},
    { toJSON: () => null },
    { toJSON: () => ({ md5: 'zzz' }) },
    { toJSON: () => ({ sha1: 'f' }) },
  ])('releases an R2 body with malformed stored checksums %#', async (checksums) => {
    const { bucket, call } = fixture()
    const cancel = vi.fn<() => void>()
    const result = { ...object, checksums, body: new ReadableStream<Uint8Array>({ cancel }) }
    bucket.get.mockResolvedValue(result)
    await expect(call('r2.get')).rejects.toThrow('Invalid R2 checksums')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('passes quoted ETag lists to the native Headers overload for reads and writes', async () => {
    const { bucket, ctx, call } = fixture()
    const condition = { 'if-match': '"a,b", "abc"', 'if-none-match': 'W/"old"' }
    const onlyIf = new Headers(condition)
    bucket.get.mockResolvedValueOnce(object)
    expect(await call('r2.get', { onlyIf: condition })).toEqual(
      json({ metadata, body: null, range: null }),
    )
    expect(bucket.get).toHaveBeenCalledExactlyOnceWith(object.key, { onlyIf })
    bucket.put.mockResolvedValueOnce(null)
    const body = Uint8Array.of(1)
    const args = { binding: 'BUCKET', key: object.key, options: {}, onlyIf: condition }
    expect(await runR2Call('r2.putIf', args, body, ctx)).toEqual(json(null))
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith(object.key, body, {
      customMetadata: {},
      onlyIf,
    })
    for (const sent of [bucket.get.mock.calls[0]?.[1], bucket.put.mock.calls[0]?.[2]]) {
      if (
        !sent ||
        typeof sent !== 'object' ||
        !('onlyIf' in sent) ||
        !(sent.onlyIf instanceof Headers)
      )
        throw new TypeError('Missing conditional headers')
      expect([...sent.onlyIf]).toEqual([...onlyIf])
    }
    expect(bucket.head).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'preserves R2 timestamp precision (%s) across reads and writes',
    async (seconds) => {
      const { bucket, ctx, call } = fixture()
      const before = 9_223_372_036_854
      const after = 1_700_000_000_123
      const condition = {
        uploadedAfter: after,
        uploadedBefore: before,
        ...(seconds && { secondsGranularity: true }),
      }
      const onlyIf = {
        uploadedAfter: new Date(after),
        uploadedBefore: new Date(before),
        ...(seconds && { secondsGranularity: true }),
      }
      bucket.get.mockResolvedValueOnce(null)
      expect(await call('r2.get', { onlyIf: condition })).toEqual(json(null))
      expect(bucket.get).toHaveBeenCalledExactlyOnceWith(object.key, { onlyIf })
      const body = Uint8Array.of(1)
      bucket.put.mockResolvedValueOnce(object)
      const args = { binding: 'BUCKET', key: object.key, options: {}, onlyIf: condition }
      expect(await runR2Call('r2.putIf', args, body, ctx)).toEqual(json(metadata))
      expect(bucket.put).toHaveBeenCalledExactlyOnceWith(object.key, body, {
        customMetadata: {},
        onlyIf,
      })
    },
  )

  it('submits metadata and conditions in one write and preserves failures', async () => {
    const { bucket, ctx, call } = fixture()
    const body = Uint8Array.of(0, 255)
    const options = { httpMetadata: requestHttpMetadata, customMetadata }
    const put = (condition: unknown) =>
      runR2Call(
        'r2.putIf',
        { binding: 'BUCKET', key: object.key, options, onlyIf: condition },
        body,
        ctx,
      )
    await expect(put(undefined)).rejects.toThrow('Invalid R2 condition')
    expect(bucket.put).not.toHaveBeenCalled()
    bucket.put
      .mockResolvedValueOnce(object)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce(null)
    expect(await put({ etagMatches: 'abc', uploadedBefore: 0 })).toEqual(json(metadata))
    expect(bucket.put).toHaveBeenCalledExactlyOnceWith(object.key, body, {
      httpMetadata,
      customMetadata,
      onlyIf: { etagMatches: 'abc', uploadedBefore: new Date(0) },
    })
    expect(await put({ etagDoesNotMatch: '*' })).toEqual(json(null))
    await expect(put({ etagMatches: 'abc' })).rejects.toThrow('write failed')
    await expect(call('r2.put', options, body)).rejects.toThrow('Invalid R2 object')
    expect(bucket.head).not.toHaveBeenCalled()
    expect(bucket.put).toHaveBeenCalledTimes(4)
  })

  it('exposes a lazily consumed body, including used state through EOF', async () => {
    const { bucket, call, ctx } = fixture()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([255, 0]))
        controller.enqueue(new Uint8Array([3, 4, 5]))
        controller.close()
      },
    })
    bucket.get.mockResolvedValue({ ...object, body })
    expect(await call('r2.get')).toEqual(json({ metadata, body: { id: 1 } }))
    expect(body.locked).toBe(false)
    expect(await ctx.streams.run('stream.used', 1)).toEqual(json(false))
    expect(await ctx.streams.run('stream.read', 1)).toEqual(new Uint8Array([255, 0]))
    expect(await ctx.streams.run('stream.used', 1)).toEqual(json(true))
    expect(await ctx.streams.run('stream.read', 1)).toEqual(new Uint8Array([3, 4, 5]))
    expect(await ctx.streams.run('stream.read', 1)).toHaveLength(0)
    expect(await ctx.streams.run('stream.used', 1)).toEqual(json(true))
  })

  it('forwards typed ranges and dates, preserving returned offsets separately from object size', async () => {
    const { bucket, call, ctx } = fixture()
    const body = new ReadableStream<Uint8Array>()
    const range = { offset: 3, length: 2 }
    bucket.get.mockResolvedValueOnce({ ...object, range, body })
    const onlyIf = {
      etagMatches: 'abc',
      uploadedBefore: new Date(1700000001000),
      uploadedAfter: new Date(0),
    }
    const options = {
      range: { suffix: 2 },
      onlyIf: { etagMatches: 'abc', uploadedBefore: 1700000001000, uploadedAfter: 0 },
    }
    expect(await call('r2.get', options)).toEqual(json({ metadata, body: { id: 1 }, range }))
    expect(bucket.get).toHaveBeenCalledWith(object.key, { range: options.range, onlyIf })
    expect(ctx.streams.take(1)).toBe(body)
    expect(body.locked).toBe(false)
    bucket.get.mockResolvedValue(null)
    await Promise.all(
      [{ offset: 0 }, { offset: 4294967297, length: 2 }, { length: 3 }].map(async (request) => {
        expect(await call('r2.get', { range: request })).toEqual(json(null))
        expect(bucket.get).toHaveBeenCalledWith(object.key, { range: request })
      }),
    )
  })

  it('releases invalid read results without registering their streams', async () => {
    const { bucket, call, ctx } = fixture()
    const cancel = vi.fn<() => void>()
    const body = () => new ReadableStream<Uint8Array>({ cancel })
    bucket.get
      .mockResolvedValueOnce({ ...object, size: -1, body: body() })
      .mockResolvedValueOnce({ ...object, range: { offset: 4, length: 2 }, body: body() })
      .mockResolvedValueOnce({ ...object, body: body() })
    await expect(call('r2.get')).rejects.toThrow('Invalid R2 object')
    await expect(call('r2.get', { range: { suffix: 2 } })).rejects.toThrow(
      'Invalid R2 returned range',
    )
    expect(await call('r2.get', { range: 'bytes=5-' })).toEqual(json('invalid_range'))
    expect(cancel).toHaveBeenCalledTimes(3)
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('preserves an unsatisfied range when canceling an unused body fails', async () => {
    const { bucket, call } = fixture()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('already disconnected'))
    bucket.get.mockResolvedValueOnce({ ...object, body: new ReadableStream({ cancel }) })
    expect(await call('r2.get', { range: 'bytes=5-10' })).toEqual(json('invalid_range'))
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('leaves a locked response with its existing reader', async () => {
    const { bucket, call, ctx } = fixture()
    const bytes = Uint8Array.of(1, 2, 3, 4, 5)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const reader = body.getReader()
    bucket.get.mockResolvedValueOnce({ ...object, body })
    await expect(call('r2.get')).rejects.toThrow('Invalid R2 body')
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
    expect(await reader.read()).toEqual({ value: bytes, done: false })
    reader.releaseLock()
  })

  it('only registers streams for bodyful conditional hits', async () => {
    const { bucket, call, ctx } = fixture()
    const options = { onlyIf: { etagDoesNotMatch: 'abc' } }
    bucket.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(object)
      .mockResolvedValueOnce(object)
    expect(await call('r2.get', options)).toEqual(json(null))
    expect(await call('r2.get', options)).toEqual(json({ metadata, body: null, range: null }))
    expect(bucket.get).toHaveBeenCalledWith(object.key, { onlyIf: { etagDoesNotMatch: 'abc' } })
    await expect(call('r2.get', {})).rejects.toThrow('Invalid R2 body')
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('maps only the documented range error', async () => {
    const { bucket, call } = fixture()
    bucket.get
      .mockRejectedValueOnce(new Error('out of bounds (10039)'))
      .mockRejectedValueOnce(new Error('other (10039) error'))
    const options = { range: { offset: 6 } }
    expect(await call('r2.get', options)).toEqual(json('invalid_range'))
    await expect(call('r2.get', options)).rejects.toThrow('other (10039) error')
    bucket.get.mockResolvedValueOnce({
      ...object,
      body: new ReadableStream(),
      range: { offset: 3, length: 3 },
    })
    await expect(call('r2.get', options)).rejects.toThrow('Invalid R2 returned range')
  })

  it('passes a stream to R2 exactly once without reading it in the bridge', async () => {
    const { bucket, ctx } = fixture()
    const pull = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 })
    const { id: stream } = ctx.streams.add(source)
    const args = {
      binding: 'BUCKET',
      key: object.key,
      stream,
      options: { customMetadata },
    }
    bucket.put.mockResolvedValueOnce(object)
    expect(await runR2Call('r2.putStream', args, new Uint8Array(), ctx)).toEqual(json(metadata))
    expect(bucket.put).toHaveBeenCalledWith(object.key, source, { customMetadata })
    expect(bucket.put.mock.calls[0][1]).toBe(source)
    expect(pull).not.toHaveBeenCalled()
    await expect(runR2Call('r2.putStream', args, new Uint8Array(), ctx)).rejects.toThrow(
      'Unknown stream',
    )
    expect(bucket.put).toHaveBeenCalledOnce()
  })

  it('cancels unused upload streams on failed writes', async () => {
    const { bucket, ctx } = fixture()
    const cancel = vi.fn<() => Promise<void>>(() => new Promise<void>(() => {}))
    const put = (onlyIf: unknown) => {
      const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
      const args = {
        binding: 'BUCKET',
        key: object.key,
        stream,
        onlyIf,
        options: {},
      }
      return runR2Call('r2.putStreamIf', args, new Uint8Array(), ctx)
    }
    bucket.put.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('write failed'))
    expect(await put({ etagMatches: 'stale' })).toEqual(json(null))
    expect(bucket.put).toHaveBeenCalledWith(object.key, expect.any(ReadableStream), {
      onlyIf: { etagMatches: 'stale' },
      customMetadata: {},
    })
    await expect(put({ etagMatches: 'tag' })).rejects.toThrow('write failed')
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('rejects missing or conflicting streaming put inputs before writing', async () => {
    const { bucket, ctx } = fixture()
    const args = { binding: 'BUCKET', key: object.key, options: {} }
    await expect(runR2Call('r2.putStream', args, new Uint8Array(), ctx)).rejects.toThrow(/stream/u)
    const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>())
    await expect(
      runR2Call('r2.putStream', { ...args, stream }, Uint8Array.of(1), ctx),
    ).rejects.toThrow(/stream/u)
    expect(bucket.put).not.toHaveBeenCalled()
  })

  it.each(['Standard', 'InfrequentAccess'])(
    'carries %s on guarded streams, buffers, heads and pages',
    async (storageClass) => {
      const { bucket, ctx, call } = fixture()
      const options = { storageClass }
      const stored = { ...object, storageClass }
      const expected = { ...metadata, storage_class: storageClass }
      bucket.put.mockResolvedValue(stored)
      const body = Uint8Array.of(1)
      expect(await call('r2.put', options, body)).toEqual(json(expected))
      expect(bucket.put).toHaveBeenCalledExactlyOnceWith(object.key, body, {
        customMetadata: {},
        storageClass,
      })
      const input = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
      const { id: stream } = ctx.streams.add(input)
      const args = {
        binding: 'BUCKET',
        key: object.key,
        options,
        onlyIf: { etagDoesNotMatch: '*' },
        stream,
      }
      expect(await runR2Call('r2.putStreamIf', args, new Uint8Array(), ctx)).toEqual(json(expected))
      expect(bucket.put).toHaveBeenLastCalledWith(object.key, input, {
        customMetadata: {},
        storageClass,
        onlyIf: { etagDoesNotMatch: '*' },
      })
      bucket.head.mockResolvedValueOnce(stored)
      expect(await call('r2.head')).toEqual(json(expected))
      bucket.list.mockResolvedValueOnce({
        objects: [stored],
        truncated: false,
        delimitedPrefixes: [],
      })
      expect(await call('r2.list', { include: ['httpMetadata', 'customMetadata'] })).toEqual(
        json({ objects: [expected], truncated: false, cursor: null, delimited_prefixes: [] }),
      )
    },
  )

  it.each(['', 'STANDARD_IA', 'standard', 'Infrequent Access', 0, false])(
    'rejects an invalid storage class %o before upload',
    async (storage_class) => {
      const { bucket, call } = fixture()
      await expect(call('r2.put', { storageClass: storage_class })).rejects.toThrow(
        'Invalid R2 storage class',
      )
      expect(bucket.put).not.toHaveBeenCalled()
    },
  )

  it('omits unreported storage classes and cancels malformed reads', async () => {
    const { bucket, call } = fixture()
    const missing = { ...object, storageClass: '' }
    bucket.head.mockResolvedValueOnce(missing)
    expect(await call('r2.head')).toEqual(json(metadata))
    const cancel = vi.fn<() => void>()
    const invalid = { ...object, storageClass: 0, body: new ReadableStream<Uint8Array>({ cancel }) }
    bucket.get.mockResolvedValueOnce(invalid)
    await expect(call('r2.get')).rejects.toThrow('Invalid R2 storage class')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    { include: 'all', fields: ['httpMetadata', 'customMetadata'] },
    { include: 'http', fields: ['httpMetadata'] },
    { include: 'custom', fields: ['customMetadata'] },
    { include: 'none', fields: [] },
  ])('requests and serializes only the $include metadata selection', async ({ fields }) => {
    const { bucket, call } = fixture()
    const stored = {
      ...object,
      get httpMetadata() {
        if (!fields.includes('httpMetadata')) throw new Error('unexpected HTTP metadata access')
        return httpMetadata
      },
      get customMetadata() {
        if (!fields.includes('customMetadata')) throw new Error('unexpected custom metadata access')
        return customMetadata
      },
    }
    bucket.list.mockResolvedValueOnce({
      objects: [stored],
      truncated: false,
      delimitedPrefixes: [],
    })
    const compact = {
      ...metadata,
      http_metadata: fields.includes('httpMetadata') ? metadata.http_metadata : undefined,
      custom_metadata: fields.includes('customMetadata') ? metadata.custom_metadata : undefined,
    }
    expect(await call('r2.list', { include: fields })).toEqual(
      json({ objects: [compact], truncated: false, cursor: null, delimited_prefixes: [] }),
    )
    expect(bucket.list).toHaveBeenCalledExactlyOnceWith({ include: fields })
  })

  it.each(
    [undefined, null, 1, 'unknown', ['unknown'], ['httpMetadata', false]].map((invalid) => ({
      invalid,
    })),
  )('rejects invalid list selections %# before R2', async ({ invalid }) => {
    const { bucket, call } = fixture()
    await expect(call('r2.list', { include: invalid })).rejects.toThrow('Invalid R2 list include')
    expect(bucket.list).not.toHaveBeenCalled()
  })

  it.each(['notes/%2F +茶', 'é'.repeat(512)])(
    'passes a literal exclusive start key with the opaque cursor %#',
    async (key) => {
      const { bucket, call } = fixture()
      bucket.list.mockResolvedValueOnce({ objects: [], truncated: false, delimitedPrefixes: [] })
      await call('r2.list', { startAfter: key, cursor: 'a+/=', include: [] })
      expect(bucket.list).toHaveBeenCalledExactlyOnceWith({
        startAfter: key,
        cursor: 'a+/=',
        include: [],
      })
    },
  )

  it.each([1])('rejects a non-string exclusive start key %#', async (startAfter) => {
    const { bucket, call } = fixture()
    await expect(call('r2.list', { startAfter, include: [] })).rejects.toThrow(TypeError)
    expect(bucket.list).not.toHaveBeenCalled()
  })

  it('requests metadata in listings and preserves prefixes and opaque cursors', async () => {
    const { bucket, call } = fixture()
    const options = {
      prefix: 'notes/',
      delimiter: '/',
      cursor: 'abc+=',
      limit: 2,
      include: ['httpMetadata', 'customMetadata'],
    }
    bucket.list.mockResolvedValueOnce({
      objects: [object],
      truncated: true,
      cursor: 'def+=',
      delimitedPrefixes: ['notes/sub/'],
    })
    expect(await call('r2.list', options)).toEqual(
      json({
        objects: [metadata],
        truncated: true,
        cursor: 'def+=',
        delimited_prefixes: ['notes/sub/'],
      }),
    )
    expect(bucket.list).toHaveBeenCalledWith(options)
    bucket.list.mockResolvedValueOnce({ objects: [], truncated: false, delimitedPrefixes: [] })
    expect(await call('r2.list', { include: ['httpMetadata', 'customMetadata'] })).toEqual(
      json({ objects: [], truncated: false, cursor: null, delimited_prefixes: [] }),
    )
  })

  it.each([1, 1000])('forwards the R2 list boundary %s', async (limit) => {
    const { bucket, call } = fixture()
    bucket.list.mockResolvedValueOnce({ objects: [], truncated: false, delimitedPrefixes: [] })
    await call('r2.list', { limit, include: [] })
    expect(bucket.list).toHaveBeenCalledWith(expect.objectContaining({ limit }))
  })

  it('allows an empty truncated page with a fresh cursor', async () => {
    const { bucket, call } = fixture()
    bucket.list.mockResolvedValueOnce({
      objects: [],
      truncated: true,
      delimitedPrefixes: [],
      cursor: 'def+/=',
    })
    expect(await call('r2.list', { cursor: 'abc+/=', include: [] })).toEqual(
      json({ objects: [], truncated: true, cursor: 'def+/=', delimited_prefixes: [] }),
    )
  })

  it('propagates missing bindings, malformed metadata and bucket failures', async () => {
    const { bucket, call } = fixture()
    await expect(
      runR2Call('r2.open', { binding: 'missing' }, new Uint8Array(), new Invocation({})),
    ).rejects.toBeInstanceOf(MissingBinding)
    bucket.head.mockResolvedValue({ ...object, uploaded: new Date(NaN) })
    await expect(call('r2.head')).rejects.toThrow('Invalid R2 date')
    bucket.put.mockRejectedValue(new Error('digest mismatch'))
    await expect(call('r2.put', { md5: '0'.repeat(32) })).rejects.toThrow('digest mismatch')
  })
})

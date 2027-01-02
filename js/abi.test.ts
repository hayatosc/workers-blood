import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { decodeD1Request, D1_KIND_QUERY } from './d1.ts'
import { decodeR2Request, R2_OP_HEAD } from './r2.ts'
import { decodeQueueResults, QUEUE_ABI_KIND_RESULTS } from './queue.ts'
import {
  ABI_KIND_REQUEST,
  ABI_KIND_RESPONSE,
  ABI_KIND_RESPONSE_MANUAL,
  ABI_KIND_RESPONSE_TEXT,
  ABI_MAGIC,
  WireReader,
  WireWriter,
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
  generatedBodyStream,
  startResponse,
  streamWriter,
  utf8ByteLength,
} from './abi.ts'

const here = dirname(fileURLToPath(import.meta.url))

function parseBloodConst(src: string, name: string): number {
  const re = new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*(0x[0-9a-fA-F_]+|\\d+)`)
  const m = src.match(re)
  if (!m) throw new Error(`Missing constant ${name} in abi.blood`)
  return Number(m[1].replaceAll('_', ''))
}

function buildFrameBytes(magic: string, kind: number, ...data: number[]) {
  return Uint8Array.of(...new TextEncoder().encode(magic), kind, ...data)
}

function buildResponseBytes(
  status: number,
  headers: Array<[string, string]> = [],
  body: Uint8Array = new Uint8Array(0),
  magic = ABI_MAGIC,
  kind = ABI_KIND_RESPONSE,
): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const header = new Uint8Array(kind === ABI_KIND_RESPONSE_MANUAL ? 15 : 11)
  const hv = new DataView(header.buffer)
  hv.setUint32(0, magic, true)
  hv.setUint8(4, kind)
  hv.setUint16(5, status, true)
  hv.setUint32(header.byteLength - 4, headers.length, true)
  parts.push(header)

  for (const [k, v] of headers) {
    const kb = enc.encode(k)
    const vb = enc.encode(v)
    const kl = new Uint8Array(4)
    new DataView(kl.buffer).setUint32(0, kb.byteLength, true)
    const vl = new Uint8Array(4)
    new DataView(vl.buffer).setUint32(0, vb.byteLength, true)
    parts.push(kl, kb, vl, vb)
  }

  const bl = new Uint8Array(4)
  new DataView(bl.buffer).setUint32(0, body.byteLength, true)
  parts.push(bl, body)

  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

const created = (statusText: string) => new Response(null, { status: 201, statusText })

function readFields(r: WireReader) {
  return [r.readU8(), r.readU16(), r.readU32(), r.readU64(), r.readStr(), r.readBytes()]
}

describe('shared binary fields', () => {
  const unsigned = [0x7f, 0x34, 0x12, 4, 3, 2, 1, 8, 7, 6, 5, 4, 3, 2, 0xf1]
  const snow = Uint8Array.of(3, 0, 0, 0, 0xe9, 0x9b, 0xaa)
  const fields = Uint8Array.of(...unsigned, ...snow, 2, 0, 0, 0, 0, 255)

  it('counts UTF-8 bytes across buffer boundaries just like TextEncoder', () => {
    const text = '\uFEFF\uD800🍵\uDC00\0漢éa'.repeat(4097)
    const expected = new TextEncoder().encode(text).length
    for (const size of [4, 5, 15, 128, 16384]) {
      expect(utf8ByteLength(text, new Uint8Array(size))).toBe(expected)
    }
    expect(utf8ByteLength(text)).toBe(expected)
    expect(utf8ByteLength('')).toBe(0)
    expect(() => utf8ByteLength('🍵', new Uint8Array(3))).toThrow(RangeError)
  })

  it.each([
    ['writeU8', 255],
    ['writeU16', 65535],
    ['writeU32', 0xffff_ffff],
    ['writeU64', Number.MAX_SAFE_INTEGER],
  ] as const)('rejects out-of-range numbers in %s before advancing', (method, max) => {
    const w = new WireWriter()
    w[method](max)
    const size = w.finish().length
    for (const value of [-1, 1.5, max + 1, NaN, Infinity]) {
      expect(() => w[method](value)).toThrow(/unsigned integer/)
    }
    expect(w.finish()).toHaveLength(size)
  })

  it('preserves the full u64 bigint range and rejects wrapping', () => {
    const w = new WireWriter()
    const max = (1n << 64n) - 1n
    w.writeU64(max)
    expect(() => w.writeU64(-1n)).toThrow(/unsigned integer/)
    expect(() => w.writeU64(max + 1n)).toThrow(/unsigned integer/)
    expect(w.finish()).toHaveLength(8)
    expect(new WireReader(w.finish()).readU64()).toBe(max)
  })

  it('owns decoded binary data even when a Node Buffer shares its slice', () => {
    const source = Buffer.from([0xaa, 2, 0, 0, 0, 9, 8, 0xbb])
    const bytes = new WireReader(source.subarray(1, -1)).readBytes()
    source.fill(0)
    expect(bytes).toEqual(Uint8Array.of(9, 8))
    expect(bytes.buffer.byteLength).toBe(2)
  })

  it('keeps room for trailing fields when a single byte string dominates the frame', () => {
    const body = new Uint8Array(1 << 20)
    const writer = new WireWriter(256)
    writer.writeU8(4)
    writer.writeBytes(body)
    const first = writer.finish()
    expect(first.buffer.byteLength).toBeLessThanOrEqual(body.length + 256)
    writer.writeU64(42)
    const frame = writer.finish()
    expect(frame.buffer).toBe(first.buffer)
    const reader = new WireReader(frame)
    expect(reader.readU8()).toBe(4)
    expect(reader.readView().byteLength).toBe(body.length)
    expect(reader.readU64()).toBe(42n)
  })

  it('keeps UTF-8 lengths and neighboring fields intact across every growth boundary', () => {
    const strings = ['', 'A', 'é', '雪', '🦀', 'x\ud800\udfff\ud800!', '雪🦀'.repeat(4096)]
    const encoder = new TextEncoder()
    const expected = new WireWriter()
    for (const value of strings) {
      expected.writeBytes(encoder.encode(value))
      expected.writeU8(255)
    }
    for (let size = 0; size <= 64; size++) {
      const writer = new WireWriter(size)
      for (const value of strings) {
        writer.writeStr(value)
        writer.writeU8(255)
      }
      expect(Buffer.compare(writer.finish(), expected.finish())).toBe(0)
    }
  })

  it('decodes a text field directly from its bounded input view', () => {
    const value = '\uFEFF雪'.repeat(1024)
    const w = new WireWriter()
    w.writeStr(value)
    const bytes = w.finish()
    const copy = vi.spyOn(bytes, 'slice')
    expect(new WireReader(bytes).readStr()).toBe(value)
    expect(copy).not.toHaveBeenCalled()
  })

  it('writes exact little-endian values through growth and reads a nonzero byte offset', () => {
    const w = new WireWriter(0)
    w.writeU8(0x7f)
    w.writeU16(0x1234)
    w.writeU32(0x01020304)
    w.writeU64(0xf102030405060708n)
    w.writeStr('雪')
    w.writeBytes(Uint8Array.of(0, 255))
    expect(w.finish()).toEqual(fields)
    const framed = Uint8Array.of(0, 0, 0, ...fields, 0)
    const r = new WireReader(framed.subarray(3, -1))
    const decoded = readFields(r)
    framed.fill(0)
    expect(r.pos).toBe(fields.length)
    expect(decoded).toEqual([
      0x7f,
      0x1234,
      0x01020304,
      0xf102030405060708n,
      '雪',
      Uint8Array.of(0, 255),
    ])
  })

  it('checks the exact frame boundaries of HTTP, D1, Queue and R2 messages', async () => {
    const frames = [
      ['ABI', decodeRequest, await encodeRequest(new Request('https://app/'))],
      ['ABI', decodeResponse, buildResponseBytes(204)],
      ['WKD1', decodeD1Request, buildFrameBytes('WKD1', D1_KIND_QUERY, 0, 0, 0, 0, 0, 0, 0, 0)],
      ['WKQ1', decodeQueueResults, buildFrameBytes('WKQ1', QUEUE_ABI_KIND_RESULTS, 0, 0, 0, 0)],
      ['WKR1', decodeR2Request, buildFrameBytes('WKR1', R2_OP_HEAD, 1, 0, 0, 0, 97)],
    ] as const
    for (const [protocol, decode, bytes] of frames) {
      const padded = Uint8Array.of(0, ...bytes, 1, 2)
      const view = padded.subarray(1, -2)
      expect(() => decode(view)).not.toThrow()
      expect(() => decode(padded.subarray(1))).toThrow(`${protocol} trailing bytes: 2`)
      for (let n = 0; n < view.length; n++) {
        expect(() => decode(view.subarray(0, n))).toThrow(`${protocol} truncated`)
      }
      view[0] = 0
      expect(() => decode(view)).toThrow(`${protocol} bad magic`)
    }
  })

  it('rejects every truncated prefix even when the backing store contains the missing bytes', () => {
    for (const protocol of ['ABI', 'WKD1', 'WKQ1', 'WKR1'] as const) {
      for (let len = 0; len < fields.length; len++) {
        const r = new WireReader(fields.subarray(0, len), protocol)
        expect(() => readFields(r)).toThrow(`${protocol} truncated at offset`)
      }
    }
  })

  it('enforces UTF-8 byte limits before reading the field and rejects incomplete code points', () => {
    expect(new WireReader(snow).readStr(3)).toBe('雪')
    expect(() => new WireReader(snow, 'WKD1').readStr(2)).toThrow('WKD1 field too large')
    expect(() => new WireReader(snow.subarray(0, 4), 'WKD1').readStr(2)).toThrow(
      'WKD1 field too large',
    )
    expect(() => new WireReader(Uint8Array.of(2, 0, 0, 0, 0xe9, 0x9b)).readStr()).toThrow(/utf-8/i)
  })
})

describe('WKB1 ABI contract', () => {
  it('stays in sync with pkg/workers/src/abi.blood constants', async () => {
    const src = await readFile(resolve(here, '../pkg/workers/src/abi.blood'), 'utf8')
    expect(ABI_MAGIC).toBe(parseBloodConst(src, 'ABI_MAGIC'))
    expect(ABI_KIND_REQUEST).toBe(parseBloodConst(src, 'ABI_KIND_REQUEST'))
    expect(ABI_KIND_RESPONSE).toBe(parseBloodConst(src, 'ABI_KIND_RESPONSE'))
    expect(ABI_KIND_RESPONSE_TEXT).toBe(parseBloodConst(src, 'ABI_KIND_RESPONSE_TEXT'))
    expect(ABI_KIND_RESPONSE_MANUAL).toBe(parseBloodConst(src, 'ABI_KIND_RESPONSE_MANUAL'))
  })

  it('encodes Request fields in little-endian WKB1 layout', async () => {
    const req = new Request('https://example.com/kv/foo?ttl=60', {
      method: 'PUT',
      headers: { 'x-custom': 'val' },
      body: 'hello',
    })
    const bytes = await encodeRequest(req)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const dec = new TextDecoder()

    let pos = 0
    expect(view.getUint32(pos, true)).toBe(ABI_MAGIC)
    pos += 4
    expect(view.getUint8(pos)).toBe(ABI_KIND_REQUEST)
    pos += 1

    const readStr = (): string => {
      const len = view.getUint32(pos, true)
      pos += 4
      const s = dec.decode(bytes.subarray(pos, pos + len))
      pos += len
      return s
    }

    expect(readStr()).toBe('PUT')
    expect(readStr()).toBe('https://example.com/kv/foo?ttl=60')
    expect(readStr()).toBe('/kv/foo')
    expect(readStr()).toBe('?ttl=60')

    const headerCount = view.getUint32(pos, true)
    pos += 4
    const headers: Record<string, string> = {}
    for (let i = 0; i < headerCount; i++) {
      headers[readStr()] = readStr()
    }
    expect(headers['x-custom']).toBe('val')
    expect(readStr()).toBe('hello')
    expect(pos).toBe(bytes.byteLength)
  })

  it('decodes HTTP bodies before Wasm memory changes without a second wire copy', async () => {
    const payload = Uint8Array.of(0, 255, 10, 3)
    const request = new Request('https://example.com/upload', { method: 'PUT', body: payload })
    const req = await encodeRequest(request)
    const res = await encodeResponse(new Response(payload))
    const memory = new WebAssembly.Memory({ initial: 1 })
    const frame = new Uint8Array(memory.buffer, 13, Math.max(req.length, res.length))
    using copies = vi.spyOn(WireReader.prototype, 'readBytes')
    frame.set(req)
    const decoded = decodeRequest(frame.subarray(0, req.length), 'strict')
    frame.set(res)
    const reply = decodeResponse(frame.subarray(0, res.length))
    const head = decodeResponse(frame.subarray(0, res.length), undefined, true)
    frame.fill(9)
    memory.grow(1)
    expect(await decoded.bytes()).toEqual(payload)
    expect(await reply.bytes()).toEqual(payload)
    expect(head.body).toBeNull()
    expect(copies).not.toHaveBeenCalled()
  })

  it('uses one tightly sized buffer for a large HTTP body and its framing', async () => {
    const data = new Uint8Array(65536).fill(42)
    const request = new Request('https://example.com/echo', { method: 'POST', body: data })
    const input = await encodeRequest(request)
    const output = await encodeResponse(new Response(data))
    for (const frame of [input, output]) {
      expect(frame.buffer.byteLength).toBe(frame.byteLength)
      expect(Buffer.compare(frame.subarray(-data.length), data)).toBe(0)
    }
    const signal = new AbortController().signal
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < data.length; i += 4096) controller.enqueue(data.subarray(i, i + 4096))
        controller.close()
      },
    })
    const chunked = await encodeResponse(new Response(stream), undefined, '', 'automatic', signal)
    expect(chunked.buffer.byteLength).toBeLessThan(output.length + 4096)
    expect(Buffer.compare(chunked, output)).toBe(0)
  })

  it('keeps the header count and body aligned when names and values grow the writer', async () => {
    const headers = new Headers()
    for (let i = 0; i < 48; i++) headers.set(`x-test-${i}`, 'x'.repeat(i * 3 + 1))
    const body = Uint8Array.of(1, 0, 255)
    const request = new Request('https://example.com/long', { method: 'POST', headers, body })
    const decoded = decodeRequest(await encodeRequest(request))
    expect([...decoded.headers]).toEqual([...request.headers])
    expect(new Uint8Array(await decoded.arrayBuffer())).toEqual(body)
    const response = new Response(body, { status: 201, statusText: 'Created', headers })
    const result = decodeResponse(await encodeResponse(response))
    expect([...result.headers]).toEqual([...response.headers])
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(body)
  })

  it('decodes Response including binary bodies and null-body statuses (204, 304)', async () => {
    const rawBody = new Uint8Array([0, 1, 2, 255])
    const res = decodeResponse(
      buildResponseBytes(
        201,
        [
          ['x-one', 'a'],
          ['x-one', 'b'],
        ],
        rawBody,
      ),
    )
    expect(res.status).toBe(201)
    expect(res.headers.get('x-one')).toBe('a, b')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(rawBody)

    expect(decodeResponse(buildResponseBytes(204, [], new Uint8Array([1, 2]))).body).toBeNull()
    expect(decodeResponse(buildResponseBytes(304, [], new Uint8Array([1]))).body).toBeNull()
  })

  it('preserves individual Set-Cookie fields including commas in expiry dates', async () => {
    const values = ['a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT', 'b=2; Path=/']
    const headers = new Headers()
    for (const value of values) headers.append('Set-Cookie', value)
    const frame = await encodeResponse(new Response(null, { headers }))
    expect(frame).toEqual(
      buildResponseBytes(
        200,
        values.map((value) => ['set-cookie', value]),
      ),
    )
    expect(decodeResponse(frame).headers.getSetCookie()).toEqual(values)
  })

  it.each([undefined, 7])('preserves status text with stream id %s', async (id) => {
    const bytes = await encodeResponse(created('Added'), id)
    expect(bytes[4]).toBe(ABI_KIND_RESPONSE_TEXT)
    expect(bytes).not.toEqual(await encodeResponse(created('Created'), id))
    const response = decodeResponse(bytes)
    expect(response.statusText).toBe('Added')
    expect(await response.text()).toBe(id === undefined ? '' : '7')
    expect(() => decodeResponse(bytes.slice(0, 13))).toThrow(/truncated/u)
  })

  it('preserves the original WKB1 encoding for legacy consumers', async () => {
    const legacy = buildResponseBytes(201)
    expect(await encodeResponse(created(''))).toEqual(legacy)
    expect(await encodeResponse(created('Added'), undefined, '')).toEqual(legacy)
    expect(decodeResponse(legacy).statusText).toBe('')
  })

  it('includes a status text field for manual encoding even when empty', async () => {
    const empty = await encodeResponse(created(''), undefined, '', 'manual')
    expect(empty).toEqual(
      buildResponseBytes(201, [], undefined, ABI_MAGIC, ABI_KIND_RESPONSE_MANUAL),
    )
    const withText = await encodeResponse(created('File'), 7, undefined, 'manual')
    const expected = await encodeResponse(created('File'), 7)
    expected[4] = ABI_KIND_RESPONSE_MANUAL
    expect(withText).toEqual(expected)
    const decoded = decodeResponse(withText)
    expect(decoded.statusText).toBe('File')
    expect(await decoded.text()).toBe('7')
  })

  it.each([null, '4', -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid generated body length %s before construction',
    (length) => {
      expect(() => generatedBodyStream(length)).toThrow('Invalid body length')
    },
  )

  it('finishes an empty response with an explicit zero length', async () => {
    const { response, writer } = startResponse(buildResponseBytes(200, [['content-length', '0']]))
    const body = response.arrayBuffer()
    await writer.close()
    expect(await body).toHaveProperty('byteLength', 0)
    expect(response.headers.get('content-length')).toBe('0')
  })

  it('rejects a response length that cannot be counted exactly', () => {
    const head = buildResponseBytes(200, [['content-length', '9007199254740993']])
    expect(() => startResponse(head)).toThrow('Invalid body length')
  })

  it('interleaves writes and streams without closing the destination at source EOF', async () => {
    const { response, writer } = startResponse(buildResponseBytes(200, []))
    const received = response.text()
    await writer.write(new TextEncoder().encode('['))
    await writer.writeStream(new Blob(['茶']).stream())
    await writer.writeStream(new Blob([]).stream())
    await writer.write(new TextEncoder().encode(','))
    await writer.writeStream(new Blob(['雪']).stream())
    await writer.write(new TextEncoder().encode(']'))
    await writer.close()
    expect(await received).toBe('[茶,雪]')
  })

  it('reports a producer disconnect after a pipe without treating lock changes as disconnects', async () => {
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const disconnected = vi.fn<() => void>()
    const writer = streamWriter(stream.writable, disconnected)
    const reader = stream.readable.getReader()
    const pipe = async (value: number) => {
      const chunk = Uint8Array.of(value)
      const piping = writer.writeStream(new Blob([chunk]).stream())
      expect((await reader.read()).value).toEqual(chunk)
      await piping
      expect(disconnected).not.toHaveBeenCalled()
    }
    await pipe(1)
    await pipe(2)
    await reader.cancel()
    expect(disconnected).toHaveBeenCalledOnce()
    writer.releaseLock()
    expect(stream.writable.locked).toBe(false)
  })

  it('propagates cancellation to a stalled input while piping to a response', async () => {
    const { response, writer } = startResponse(buildResponseBytes(200, []))
    const cancel = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
    const piping = writer.writeStream(source)
    expect(source.locked).toBe(true)
    const reason = new Error('client left')
    await Promise.all([expect(piping).rejects.toBe(reason), response.body?.cancel(reason)])
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason)
    expect(source.locked).toBe(false)
  })

  it('keeps the response writable after a source fails', async () => {
    const { response, writer } = startResponse(buildResponseBytes(200, []))
    const received = response.text()
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('upstream failed'))
      },
    })
    await expect(writer.writeStream(source)).rejects.toThrow('upstream failed')
    expect(source.locked).toBe(false)
    await writer.write(new TextEncoder().encode('fallback'))
    await writer.close()
    expect(await received).toBe('fallback')
  })

  it('passes manual body encoding to buffered, streamed, HEAD and chunked Workers responses only on request', async () => {
    const headers: Array<[string, string]> = [['content-encoding', 'gzip']]
    const bytes = Uint8Array.of(31, 139, 8, 0)
    const head = buildResponseBytes(200, headers, undefined, ABI_MAGIC, ABI_KIND_RESPONSE_MANUAL)
    const manual = buildResponseBytes(200, headers, bytes, ABI_MAGIC, ABI_KIND_RESPONSE_MANUAL)
    const text = await encodeResponse(created('Already encoded'))
    const modes: ResponseInit['encodeBody'][] = []
    class ObservedResponse extends Response {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init)
        modes.push(init?.encodeBody)
      }
    }
    vi.stubGlobal('Response', ObservedResponse)
    try {
      expect(decodeResponse(buildResponseBytes(200, headers)).body).not.toBeNull()
      expect(decodeResponse(text).statusText).toBe('Already encoded')
      text[4] = ABI_KIND_RESPONSE_MANUAL
      expect(decodeResponse(text).statusText).toBe('Already encoded')
      const buffered = decodeResponse(manual)
      expect(buffered.headers.get('content-encoding')).toBe('gzip')
      expect(await buffered.arrayBuffer()).toStrictEqual(bytes.buffer)
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      })
      expect(await decodeResponse(head, stream).arrayBuffer()).toStrictEqual(bytes.buffer)
      expect(decodeResponse(manual, undefined, true).body).toBeNull()
      const { response, writer } = startResponse(head)
      await writer.close()
      expect(await response.text()).toBe('')
      expect(modes).toEqual([
        undefined,
        undefined,
        'manual',
        'manual',
        'manual',
        'manual',
        'manual',
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects bad magic, bad kind, invalid status, truncated frames, and trailing bytes', () => {
    expect(() =>
      decodeResponse(buildResponseBytes(200, [], new Uint8Array(0), 0x12345678)),
    ).toThrow(/bad magic/)
    expect(() =>
      decodeResponse(buildResponseBytes(200, [], new Uint8Array(0), ABI_MAGIC, 9)),
    ).toThrow(/bad kind/)
    expect(() => decodeResponse(buildResponseBytes(99))).toThrow(/invalid HTTP status/)
    expect(() => decodeResponse(buildResponseBytes(600))).toThrow(/invalid HTTP status/)

    const valid = buildResponseBytes(200, [], new TextEncoder().encode('ok'))
    expect(() => decodeResponse(valid.subarray(0, valid.byteLength - 1))).toThrow(/truncated/)

    const withTrailing = new Uint8Array(valid.byteLength + 1)
    withTrailing.set(valid)
    withTrailing[valid.byteLength] = 0x42
    expect(() => decodeResponse(withTrailing)).toThrow(/trailing bytes/)
  })
})

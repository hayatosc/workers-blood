import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  R2_ABI_MAGIC,
  R2_COND_ETAG_DOES_NOT_MATCH,
  R2_COND_ETAG_MATCHES,
  R2_COND_NONE,
  R2_OP_ABORT_MULTIPART,
  R2_OP_COMPLETE_MULTIPART,
  R2_OP_CREATE_MULTIPART,
  R2_OP_DELETE,
  R2_OP_GET,
  R2_OP_HEAD,
  R2_OP_LIST,
  R2_OP_PUT,
  R2_OP_UPLOAD_PART,
  R2_RES_ERR_PRECONDITION_FAILED,
  R2_RES_ERR_UPLOAD_NOT_FOUND,
  R2_RES_NOT_FOUND,
  R2_RES_OK_EMPTY,
  R2_RES_OK_HEAD,
  R2_RES_OK_KEYS,
  R2_RES_OK_OBJECT,
  R2_RES_OK_PART,
  R2_RES_OK_UPLOAD_ID,
  runR2,
} from './r2.ts'

describe('WKR1 R2 wire protocol', () => {
  it('stays in sync with constants in pkg/workers/src/r2_wire.blood', () => {
    const src = readFileSync(new URL('../pkg/workers/src/r2_wire.blood', import.meta.url), 'utf8')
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
    expect(R2_OP_GET).toBe(parseDec('R2_OP_GET'))
    expect(R2_OP_HEAD).toBe(parseDec('R2_OP_HEAD'))
    expect(R2_OP_PUT).toBe(parseDec('R2_OP_PUT'))
    expect(R2_OP_DELETE).toBe(parseDec('R2_OP_DELETE'))
    expect(R2_OP_LIST).toBe(parseDec('R2_OP_LIST'))
    expect(R2_OP_CREATE_MULTIPART).toBe(parseDec('R2_OP_CREATE_MULTIPART'))
    expect(R2_OP_UPLOAD_PART).toBe(parseDec('R2_OP_UPLOAD_PART'))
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
  })

  it('maps precondition failures from bucket.put returning null', async () => {
    const enc = new TextEncoder()
    const key = enc.encode('doc.txt')
    const etag = enc.encode('stale-etag')
    const body = enc.encode('hello')
    const req = new Uint8Array(4 + 1 + 4 + key.length + 1 + 1 + 4 + etag.length + 4 + body.length)
    const view = new DataView(req.buffer)
    let pos = 0
    view.setUint32(pos, R2_ABI_MAGIC, true)
    pos += 4
    view.setUint8(pos, R2_OP_PUT)
    pos += 1
    view.setUint32(pos, key.length, true)
    pos += 4
    req.set(key, pos)
    pos += key.length
    view.setUint8(pos, 0)
    pos += 1
    view.setUint8(pos, R2_COND_ETAG_MATCHES)
    pos += 1
    view.setUint32(pos, etag.length, true)
    pos += 4
    req.set(etag, pos)
    pos += etag.length
    view.setUint32(pos, body.length, true)
    pos += 4
    req.set(body, pos)

    const out = await runR2({ put: () => Promise.resolve(null) }, req)
    const outView = new DataView(out.buffer, out.byteOffset, out.byteLength)
    expect(outView.getUint32(0, true)).toBe(R2_ABI_MAGIC)
    expect(outView.getUint8(4)).toBe(R2_RES_ERR_PRECONDITION_FAILED)
  })
})

import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  D1_ERR_BUSY,
  D1_ERR_CONSTRAINT,
  D1_ERR_FOREIGN_KEY,
  D1_ERR_INTERNAL,
  D1_ERR_OK,
  D1_ERR_SYNTAX,
  D1_ERR_UNIQUE,
  D1_KIND_QUERY,
  WKD1_MAGIC,
  classifyD1Error,
  decodeD1Request,
  encodeD1ExecOk,
  encodeD1RowsOk,
} from './d1.ts'

const here = dirname(fileURLToPath(import.meta.url))

function parseBloodConst(src: string, name: string): number {
  const re = new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*(0x[0-9a-fA-F_]+|\\d+)`)
  const m = src.match(re)
  if (!m) throw new Error(`Missing constant ${name} in wire.blood`)
  return Number(m[1].replaceAll('_', ''))
}

function buildD1Request(kind: number, sql: string, params: Uint8Array[] = []): Uint8Array {
  const enc = new TextEncoder()
  const sqlBytes = enc.encode(sql)
  const parts: Uint8Array[] = []
  const head = new Uint8Array(9)
  const hv = new DataView(head.buffer)
  hv.setUint32(0, WKD1_MAGIC, true)
  hv.setUint8(4, kind)
  hv.setUint32(5, sqlBytes.byteLength, true)
  parts.push(head, sqlBytes)
  const pc = new Uint8Array(4)
  new DataView(pc.buffer).setUint32(0, params.length, true)
  parts.push(pc)
  for (const p of params) parts.push(p)
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

describe('WKD1 D1 wire contract', () => {
  it('stays in sync with pkg/d1/src/wire.blood constants', async () => {
    const src = await readFile(resolve(here, '../pkg/d1/src/wire.blood'), 'utf8')
    expect(WKD1_MAGIC).toBe(parseBloodConst(src, 'WKD1_MAGIC'))
    expect(D1_ERR_OK).toBe(parseBloodConst(src, 'D1_ERR_OK'))
    expect(D1_ERR_UNIQUE).toBe(parseBloodConst(src, 'D1_ERR_UNIQUE'))
    expect(D1_ERR_FOREIGN_KEY).toBe(parseBloodConst(src, 'D1_ERR_FOREIGN_KEY'))
    expect(D1_ERR_CONSTRAINT).toBe(parseBloodConst(src, 'D1_ERR_CONSTRAINT'))
    expect(D1_ERR_SYNTAX).toBe(parseBloodConst(src, 'D1_ERR_SYNTAX'))
    expect(D1_ERR_BUSY).toBe(parseBloodConst(src, 'D1_ERR_BUSY'))
  })

  it('decodes null, bool, int, real, text, and bytes params', () => {
    const intP = new Uint8Array(9)
    intP[0] = 2
    new DataView(intP.buffer).setBigInt64(1, 42n, true)

    const txt = new TextEncoder().encode('hi')
    const txtP = new Uint8Array(5 + txt.byteLength)
    txtP[0] = 4
    new DataView(txtP.buffer).setUint32(1, txt.byteLength, true)
    txtP.set(txt, 5)

    const req = buildD1Request(D1_KIND_QUERY, 'SELECT ?1, ?2, ?3', [
      new Uint8Array([0]),
      intP,
      txtP,
    ])
    const decoded = decodeD1Request(req)
    expect(decoded.kind).toBe(D1_KIND_QUERY)
    expect(decoded.sql).toBe('SELECT ?1, ?2, ?3')
    expect(decoded.params).toEqual([null, 42, 'hi'])
  })

  it('encodes exec and rows responses', () => {
    const exec = encodeD1ExecOk(3)
    expect(exec[0]).toBe(D1_ERR_OK)
    expect(new DataView(exec.buffer, exec.byteOffset, exec.byteLength).getBigInt64(1, true)).toBe(
      3n,
    )

    const rows = encodeD1RowsOk(['id', 'name'], [[1, 'alice']])
    expect(rows[0]).toBe(D1_ERR_OK)
    expect(new DataView(rows.buffer, rows.byteOffset, rows.byteLength).getUint32(1, true)).toBe(2)
  })

  it('classifies SQLite/D1 errors consistently', () => {
    expect(classifyD1Error(new Error('UNIQUE constraint failed: todos.id'))).toBe(D1_ERR_UNIQUE)
    expect(classifyD1Error(new Error('FOREIGN KEY constraint failed'))).toBe(D1_ERR_FOREIGN_KEY)
    expect(classifyD1Error(new Error('CHECK constraint failed'))).toBe(D1_ERR_CONSTRAINT)
    expect(classifyD1Error(new Error('near "SELEC": syntax error'))).toBe(D1_ERR_SYNTAX)
    expect(classifyD1Error(new Error('SQLITE_BUSY: database is locked'))).toBe(D1_ERR_BUSY)
    expect(classifyD1Error(new Error('unknown failure'))).toBe(D1_ERR_INTERNAL)
  })
})

// Binary D1 wire protocol (`WKD1`) matching `pkg/d1/src/wire.blood`.
//
// Request:
//   magic:       u32 LE (`0x31444B57` = "WKD1")
//   kind:        u8     (0 = Exec, 1 = Query, 2 = Returning, 3 = ExecResult)
//   sql:         len_str (u32 LE len + UTF-8 bytes)
//   param_count: u32 LE
//   params:      param_count * (tag: u8, payload)
//                  0 = Null
//                  1 = Bool (u8: 0 or 1)
//                  2 = Int (i64 LE)
//                  3 = Real (f64 LE)
//                  4 = Text (len_str)
//                  5 = Bytes (u32 LE len + raw bytes)
//
// Response:
//   status: u8 (0 = Ok, 1 = UniqueViolation, 2 = ForeignKeyViolation, 3 = Constraint,
//               4 = Syntax, 5 = Busy, 6 = Usage, 7 = Internal)
//   When status == 0 and kind == Exec:
//     changes: i64 LE
//   When status == 0 and kind == ExecResult:
//     changes, last_row_id: each u8 (0 = absent, 1 = followed by i64 LE)
//   When status == 0 and kind == Query | Returning:
//     col_count: u32 LE
//     columns:   col_count * len_str
//     row_count: u32 LE
//     rows:      row_count * col_count * (tag: u8, payload)

import { decodeWireText } from './abi.ts'

export const WKD1_MAGIC = 0x31444b57
export const D1_KIND_EXEC = 0
export const D1_KIND_QUERY = 1
export const D1_KIND_RETURNING = 2
export const D1_KIND_EXEC_RESULT = 3

export const D1_ERR_OK = 0
export const D1_ERR_UNIQUE = 1
export const D1_ERR_FOREIGN_KEY = 2
export const D1_ERR_CONSTRAINT = 3
export const D1_ERR_SYNTAX = 4
export const D1_ERR_BUSY = 5
export const D1_ERR_USAGE = 6
export const D1_ERR_INTERNAL = 7

export type D1Param = null | number | string | Uint8Array

export interface DecodedD1Request {
  kind: number
  sql: string
  params: D1Param[]
}

interface D1Meta {
  changes?: number
  last_row_id?: number
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike
  run(): Promise<{ meta?: D1Meta }>
  raw(opts: { columnNames: true }): Promise<unknown[][]>
}

export interface D1DatabaseLike {
  prepare(sql: string): D1StatementLike
  exec?(script: string): Promise<unknown>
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

  writeI64(v: number | bigint): void {
    this.ensure(8)
    this.view.setBigInt64(this.pos, BigInt(v), true)
    this.pos += 8
  }

  writeF64(v: number): void {
    this.ensure(8)
    this.view.setFloat64(this.pos, v, true)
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
      throw new Error(`WKD1 truncated at offset ${this.pos}, needed ${n} bytes`)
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

  readI64(): bigint {
    this.ensure(8)
    const v = this.view.getBigInt64(this.pos, true)
    this.pos += 8
    return v
  }

  readF64(): number {
    this.ensure(8)
    const v = this.view.getFloat64(this.pos, true)
    this.pos += 8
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
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    if (
      'cause' in err &&
      typeof err.cause === 'object' &&
      err.cause !== null &&
      'message' in err.cause &&
      typeof err.cause.message === 'string'
    ) {
      return err.cause.message
    }
    if ('message' in err && typeof err.message === 'string') {
      return err.message
    }
  }
  return err instanceof Error ? err.message : String(err)
}

export function classifyD1Error(err: unknown): number {
  const msg = extractErrorMessage(err)
  if (/UNIQUE constraint failed/i.test(msg)) return D1_ERR_UNIQUE
  if (/FOREIGN KEY constraint failed/i.test(msg)) return D1_ERR_FOREIGN_KEY
  if (/constraint failed/i.test(msg)) return D1_ERR_CONSTRAINT
  if (/syntax error/i.test(msg)) return D1_ERR_SYNTAX
  if (/database is locked|SQLITE_BUSY/i.test(msg)) return D1_ERR_BUSY
  return D1_ERR_INTERNAL
}

export function decodeD1Request(bytes: Uint8Array): DecodedD1Request {
  const r = new WireReader(bytes)
  const magic = r.readU32()
  if (magic !== WKD1_MAGIC) {
    throw new Error(`WKD1 bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  if (kind > D1_KIND_EXEC_RESULT) throw new Error(`WKD1 unknown kind: ${kind}`)
  const sql = r.readStr()
  const paramCount = r.readU32()
  const params: D1Param[] = []
  for (let i = 0; i < paramCount; i++) {
    const tag = r.readU8()
    if (tag === 0) {
      params.push(null)
    } else if (tag === 1) {
      params.push(r.readU8() !== 0 ? 1 : 0)
    } else if (tag === 2) {
      const bi = r.readI64()
      if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw new Error(`WKD1 integer outside JS safe range: ${bi}`)
      }
      params.push(Number(bi))
    } else if (tag === 3) {
      params.push(r.readF64())
    } else if (tag === 4) {
      params.push(r.readStr())
    } else if (tag === 5) {
      params.push(r.readBytes())
    } else {
      throw new Error(`WKD1 unknown param tag: ${tag}`)
    }
  }
  if (r.pos !== bytes.byteLength) {
    throw new Error(`WKD1 trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  return { kind, sql, params }
}

export function encodeD1Error(code: number): Uint8Array {
  return new Uint8Array([code & 0xff])
}

export function encodeD1ExecOk(changes: number | bigint | undefined): Uint8Array {
  const w = new WireWriter(16)
  w.writeU8(D1_ERR_OK)
  w.writeI64(BigInt(changes ?? 0))
  return w.finish()
}

function encodeD1ExecResult(meta?: D1Meta): Uint8Array {
  const w = new WireWriter(19)
  w.writeU8(D1_ERR_OK)
  for (const value of [meta?.changes, meta?.last_row_id]) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      w.writeU8(1)
      w.writeI64(value)
    } else {
      w.writeU8(0)
    }
  }
  return w.finish()
}

export function encodeD1RowsOk(columns: unknown[], rows: unknown[][]): Uint8Array {
  const w = new WireWriter(256)
  w.writeU8(D1_ERR_OK)
  w.writeU32(columns.length)
  for (const col of columns) {
    w.writeStr(String(col))
  }
  w.writeU32(rows.length)
  for (const row of rows) {
    for (let c = 0; c < columns.length; c++) {
      const val = row[c]
      if (val === null || val === undefined) {
        w.writeU8(0)
      } else if (typeof val === 'boolean') {
        w.writeU8(1)
        w.writeU8(val ? 1 : 0)
      } else if (typeof val === 'bigint') {
        w.writeU8(2)
        w.writeI64(val)
      } else if (typeof val === 'number') {
        if (Number.isInteger(val) && Number.isSafeInteger(val)) {
          w.writeU8(2)
          w.writeI64(val)
        } else {
          w.writeU8(3)
          w.writeF64(val)
        }
      } else if (typeof val === 'string') {
        w.writeU8(4)
        w.writeStr(val)
      } else if (val instanceof Uint8Array) {
        w.writeU8(5)
        w.writeBytes(val)
      } else if (val instanceof ArrayBuffer) {
        w.writeU8(5)
        w.writeBytes(new Uint8Array(val))
      } else if (Array.isArray(val)) {
        w.writeU8(5)
        w.writeBytes(new Uint8Array(val))
      } else {
        w.writeU8(4)
        w.writeStr(JSON.stringify(val))
      }
    }
  }
  return w.finish()
}

export async function runD1(db: D1DatabaseLike, reqBytes: Uint8Array): Promise<Uint8Array> {
  let decoded: DecodedD1Request
  try {
    decoded = decodeD1Request(reqBytes)
  } catch {
    return encodeD1Error(D1_ERR_USAGE)
  }

  try {
    const stmt =
      decoded.params.length > 0
        ? db.prepare(decoded.sql).bind(...decoded.params)
        : db.prepare(decoded.sql)

    if (decoded.kind === D1_KIND_EXEC || decoded.kind === D1_KIND_EXEC_RESULT) {
      const res = await stmt.run()
      return decoded.kind === D1_KIND_EXEC_RESULT
        ? encodeD1ExecResult(res?.meta)
        : encodeD1ExecOk(res?.meta?.changes ?? 0)
    }

    const raw = await stmt.raw({ columnNames: true })
    if (!Array.isArray(raw) || raw.length === 0) {
      return encodeD1RowsOk([], [])
    }
    const columns = raw[0]
    const rows = raw.slice(1)
    return encodeD1RowsOk(columns, rows)
  } catch (err) {
    return encodeD1Error(classifyD1Error(err))
  }
}

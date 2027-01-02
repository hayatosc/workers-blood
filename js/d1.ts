// Binary D1 wire protocol (`WKD1`) matching `pkg/d1/src/wire.blood`.
//
// Request:
//   magic:       u32 LE (`0x31444B57` = "WKD1")
//   kind:        u8     (0 = Exec, 1 = Query, 2 = Returning, 3 = ExecResult, 4 = Batch, 5 = BatchResults, 6 = RunStats, 7 = BatchStats)
//   Batch | BatchResults | BatchStats: u32 LE statement count followed by that many statement bodies. Otherwise one body:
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
//               4 = Syntax, 5 = Busy, 6 = Usage, 7 = Internal, 8 = Connection, 9 = Timeout)
//   When status == 0 and kind == Exec:
//     changes: i64 LE
//   When status == 0 and kind == ExecResult:
//     changes, last_row_id: each u8 (0 = absent, 1 = followed by i64 LE)
//   When status == 0 and kind == Batch:
//     count: u32 LE, followed by count ExecResult bodies in request order
//   When status == 0 and kind == BatchResults:
//     count: u32 LE, then each ExecResult followed by u8 (0 = absent, 1 = Query body follows)
//   RunStats: ExecResult, len_str JSON statistics, optional Query body as in BatchResults.
//   BatchStats: count: u32 LE, then count RunStats bodies.
//   When status == 0 and kind == Query | Returning:
//     col_count: u32 LE
//     columns:   col_count * len_str
//     row_count: u32 LE
//     rows:      row_count * col_count * (tag: u8, payload)

import { isUnsigned, positiveU32, WireReader, WireWriter } from './abi.ts'
import type { DurableSqlLike, DurableStorageLike } from './durable.ts'
import {
  binding,
  hasMethod,
  isObject,
  isRecord,
  json,
  MissingBinding,
  type Invocation,
} from './invocation.ts'

export const WKD1_MAGIC = 0x31444b57
export const D1_KIND_EXEC = 0
export const D1_KIND_QUERY = 1
export const D1_KIND_RETURNING = 2
export const D1_KIND_EXEC_RESULT = 3
export const D1_KIND_BATCH = 4
export const D1_KIND_BATCH_RESULTS = 5
export const D1_KIND_RUN_STATS = 6
export const D1_KIND_BATCH_STATS = 7

export const D1_ERR_OK = 0
export const D1_ERR_UNIQUE = 1
export const D1_ERR_FOREIGN_KEY = 2
export const D1_ERR_CONSTRAINT = 3
export const D1_ERR_SYNTAX = 4
export const D1_ERR_BUSY = 5
export const D1_ERR_USAGE = 6
export const D1_ERR_INTERNAL = 7
export const D1_ERR_CONNECTION = 8
export const D1_ERR_TIMEOUT = 9

export type D1Param = null | number | string | Uint8Array

interface D1Statement {
  sql: string
  params: D1Param[]
}

export interface DecodedD1Request extends D1Statement {
  kind: number
}

interface D1BatchRequest {
  kind: typeof D1_KIND_BATCH | typeof D1_KIND_BATCH_RESULTS | typeof D1_KIND_BATCH_STATS
  statements: D1Statement[]
}

interface D1Meta {
  changes?: number
  last_row_id?: number
  rows_read?: number
  rows_written?: number
  size_after?: number
  total_attempts?: number
  changed_db?: boolean
  duration?: number
  timings?: { sql_duration_ms?: number }
  served_by?: string
  served_by_region?: string
  served_by_primary?: boolean
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike
  run(): Promise<{ success?: boolean; error?: string; meta?: D1Meta; results?: unknown[] | null }>
  raw(opts: { columnNames: true }): Promise<unknown[][]>
}

export interface D1DatabaseLike {
  prepare(sql: string): D1StatementLike
  batch?(
    statements: D1StatementLike[],
  ): Promise<{ success: boolean; meta?: D1Meta; error?: string; results?: unknown[] | null }[]>
  exec?(script: string): Promise<unknown>
  withSession?(constraint: string): D1SessionLike
}

interface D1SessionLike extends D1DatabaseLike {
  getBookmark(): string | null
}

function isD1Session(value: unknown): value is D1SessionLike {
  return (
    isRecord(value) &&
    typeof value.prepare === 'function' &&
    typeof value.getBookmark === 'function'
  )
}

export async function runD1Call(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  invocation: Invocation,
  report?: (error: unknown) => void,
): Promise<Uint8Array> {
  if (op === 'd1.durable') return runDurableSql(invocation.durable?.storage, body, report)
  if (op === 'd1.cursor') return openCursor(invocation, body, report)
  if (op === 'd1.cursorRows' || op === 'd1.cursorClose') {
    const cursor = invocation.value(args.id)
    if (!(cursor instanceof DurableCursor)) throw new TypeError('Invalid SQL cursor')
    if (op === 'd1.cursorClose') {
      invocation.cursors?.delete(cursor)
      cursor.close()
      return new Uint8Array()
    }
    return cursor.next(args.count, report)
  }
  if (op === 'd1.withSession') {
    const db = binding(invocation.env, args.binding)
    if (!hasMethod(db, 'withSession')) throw new MissingBinding('Missing D1 session binding')
    if (typeof args.constraint !== 'string') throw new TypeError('Invalid D1 session constraint')
    const session = db.withSession(args.constraint)
    if (!isD1Session(session)) throw new TypeError('Invalid D1 session')
    return json(invocation.save(session))
  }
  const session = invocation.value(args.id)
  if (!isD1Session(session)) throw new TypeError('Invalid D1 session handle')
  switch (op) {
    case 'd1.getBookmark':
      return json(session.getBookmark())
    case 'd1.run':
      return runD1(session, body, report)
    default:
      throw new Error('Unknown D1 operation')
  }
}

class D1Writer extends WireWriter {
  writeRows(columns: unknown[], rows: Iterable<unknown[]>, emit = true): void {
    if (emit) writeColumns(this, columns)
    const offset = this.pos
    if (emit) this.writeU32(0)
    let count = 0
    for (const row of rows) {
      if (!emit) continue
      if (!Array.isArray(row) || !columns.length || row.length !== columns.length)
        throw new TypeError('Invalid D1 row')
      for (const val of row) writeD1Value(this, val)
      count++
    }
    if (emit) this.view.setUint32(offset, count, true)
  }

  private insertStats(offset: number, meta: D1Meta): void {
    const header = new D1Writer(128)
    writeStats(header, meta)
    this.insertBytes(offset, header.finish())
  }

  writeDurableStatement(db: DurableSqlLike, kind: number, stmt: D1Statement): void {
    const stats = kind === D1_KIND_RUN_STATS || kind === D1_KIND_BATCH_STATS
    const metadata = stats || kind === D1_KIND_BATCH || kind === D1_KIND_BATCH_RESULTS
    const changes = metadata || kind === D1_KIND_EXEC
    const rows = kind !== D1_KIND_EXEC && kind !== D1_KIND_BATCH
    if (metadata) this.writeU8(1)
    const offset = this.pos
    if (changes) this.writeI64(0)
    if (metadata) this.writeU8(0)
    const statsOffset = this.pos
    if (stats || kind === D1_KIND_BATCH_RESULTS) this.writeU8(1)
    const cursor = db.exec(stmt.sql, ...durableParams(stmt.params))
    let written: number
    let read: number | undefined
    try {
      this.writeRows(cursor.columnNames, cursor.raw(), rows)
      written = cursor.rowsWritten
      if (stats) read = cursor.rowsRead
    } finally {
      cursor.close()
    }
    if (stats)
      this.insertStats(statsOffset, {
        rows_read: read,
        rows_written: written,
        size_after: db.databaseSize,
      })
    if (changes && written !== 0) this.view.setBigInt64(offset, BigInt(directChanges(db)), true)
  }

  writeI64(v: number | bigint): void {
    if (typeof v === 'number' && !Number.isSafeInteger(v)) throw new RangeError('Unsafe D1 integer')
    const integer = BigInt(v)
    if (BigInt.asIntN(64, integer) !== integer) throw new RangeError('D1 integer outside i64 range')
    const offset = this.reserve(8)
    this.view.setBigInt64(offset, integer, true)
  }

  writeF64(v: number): void {
    const offset = this.reserve(8)
    this.view.setFloat64(offset, v, true)
  }
}

class D1Reader extends WireReader {
  readI64(): bigint {
    return this.view.getBigInt64(this.advance(8), true)
  }

  readF64(): number {
    return this.view.getFloat64(this.advance(8), true)
  }
}

function extractErrorMessage(err: unknown): string {
  if (isObject(err)) {
    if (isObject(err.cause) && typeof err.cause.message === 'string') return err.cause.message
    if (typeof err.message === 'string') return err.message
  }
  return String(err)
}

export function classifyD1Error(err: unknown): number {
  if (err instanceof DOMException && err.name === 'TimeoutError') return D1_ERR_TIMEOUT
  const msg = extractErrorMessage(err)
    .trim()
    .replace(/^D1_ERROR:\s*/i, '')
  if (/^D1_TYPE_ERROR:/i.test(msg)) return D1_ERR_USAGE
  if (/^D1 DB is overloaded\./i.test(msg)) return D1_ERR_BUSY
  if (/^D1 DB (?:storage operation exceeded timeout|exceeded its CPU time limit)\b/i.test(msg))
    return D1_ERR_TIMEOUT
  if (
    /^(?:Network connection lost|Replica disconnected from primary|Cannot resolve D1 DB due to transient issue on remote node|D1 DB reset because its code was updated)\.?$/i.test(
      msg,
    )
  )
    return D1_ERR_CONNECTION
  if (/UNIQUE constraint failed/i.test(msg)) return D1_ERR_UNIQUE
  if (/FOREIGN KEY constraint failed/i.test(msg)) return D1_ERR_FOREIGN_KEY
  if (/constraint failed/i.test(msg)) return D1_ERR_CONSTRAINT
  if (/syntax error/i.test(msg)) return D1_ERR_SYNTAX
  if (/database is locked|SQLITE_BUSY/i.test(msg)) return D1_ERR_BUSY
  return D1_ERR_INTERNAL
}

function readStatement(r: D1Reader): D1Statement {
  const sql = r.readStr()
  const paramCount = r.readU32()
  const params: D1Param[] = []
  for (let i = 0; i < paramCount; i++) {
    const tag = r.readU8()
    if (tag === 0) {
      params.push(null)
    } else if (tag === 1) {
      const value = r.readU8()
      if (value > 1) throw new Error(`WKD1 invalid bool: ${value}`)
      params.push(value)
    } else if (tag === 2) {
      const bi = r.readI64()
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
  return { sql, params }
}

function decodeD1Frame(bytes: Uint8Array): DecodedD1Request | D1BatchRequest {
  const r = new D1Reader(bytes, 'WKD1')
  const magic = r.readU32()
  if (magic !== WKD1_MAGIC) {
    throw new Error(`WKD1 bad magic: 0x${magic.toString(16)}`)
  }
  const kind = r.readU8()
  let request: DecodedD1Request | D1BatchRequest
  if (kind === D1_KIND_BATCH || kind === D1_KIND_BATCH_RESULTS || kind === D1_KIND_BATCH_STATS) {
    const count = r.readU32()
    if (count === 0) throw new Error('WKD1 empty batch')
    const statements: D1Statement[] = []
    for (let i = 0; i < count; i++) statements.push(readStatement(r))
    request = { kind, statements }
  } else {
    if (kind > D1_KIND_EXEC_RESULT && kind !== D1_KIND_RUN_STATS)
      throw new Error(`WKD1 unknown kind: ${kind}`)
    request = { kind, ...readStatement(r) }
  }
  if (r.pos !== bytes.byteLength) {
    throw new Error(`WKD1 trailing bytes: ${bytes.byteLength - r.pos}`)
  }
  return request
}

export function decodeD1Request(bytes: Uint8Array): DecodedD1Request {
  const request = decodeD1Frame(bytes)
  if ('statements' in request) throw new Error('WKD1 expected a single statement')
  return request
}

export function encodeD1Error(code: number): Uint8Array {
  return new Uint8Array([code & 0xff])
}

export function encodeD1ExecOk(changes: number | bigint | undefined): Uint8Array {
  const w = new D1Writer(16)
  w.writeU8(D1_ERR_OK)
  w.writeI64(changes ?? 0)
  return w.finish()
}

function writeExecResult(w: D1Writer, meta?: D1Meta): void {
  for (const value of [meta?.changes, meta?.last_row_id]) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      w.writeU8(1)
      w.writeI64(value)
    } else {
      w.writeU8(0)
    }
  }
}

function counter(value: number | undefined): number | undefined {
  return isUnsigned(value) ? value : undefined
}

function milliseconds(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function writeStats(w: D1Writer, meta?: D1Meta): void {
  w.writeStr(
    JSON.stringify({
      rows_read: counter(meta?.rows_read),
      rows_written: counter(meta?.rows_written),
      size_after: counter(meta?.size_after),
      total_attempts: counter(meta?.total_attempts) || undefined,
      changed_db: typeof meta?.changed_db === 'boolean' ? meta.changed_db : undefined,
      duration_ms: milliseconds(meta?.duration),
      sql_duration_ms: milliseconds(meta?.timings?.sql_duration_ms),
      served_by: typeof meta?.served_by === 'string' ? meta.served_by : undefined,
      served_by_region:
        typeof meta?.served_by_region === 'string' ? meta.served_by_region : undefined,
      served_by_primary:
        typeof meta?.served_by_primary === 'boolean' ? meta.served_by_primary : undefined,
    }),
  )
}

function encodeD1ExecResult(meta?: D1Meta): Uint8Array {
  const w = new D1Writer(19)
  w.writeU8(D1_ERR_OK)
  writeExecResult(w, meta)
  return w.finish()
}

function writeD1Value(w: D1Writer, val: unknown): void {
  if (val === null) {
    w.writeU8(0)
  } else if (typeof val === 'boolean') {
    w.writeU8(1)
    w.writeU8(val ? 1 : 0)
  } else if (typeof val === 'bigint') {
    w.writeU8(2)
    w.writeI64(val)
  } else if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new TypeError('Non-finite D1 column')
    if (Number.isSafeInteger(val)) {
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
    for (const byte of val) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new TypeError('Invalid D1 BLOB')
    }
    w.writeU8(5)
    w.writeBytes(new Uint8Array(val))
  } else {
    throw new TypeError('Unsupported D1 column type')
  }
}

function writeColumns(w: D1Writer, columns: unknown[]): void {
  if (!Array.isArray(columns)) throw new TypeError('Invalid D1 columns')
  w.writeU32(columns.length)
  for (const col of columns) {
    if (typeof col !== 'string') throw new TypeError('Invalid D1 column name')
    w.writeStr(col)
  }
}

export function encodeD1RowsOk(columns: unknown[], rows: Iterable<unknown[]>): Uint8Array {
  const w = new D1Writer(256)
  w.writeU8(D1_ERR_OK)
  w.writeRows(columns, rows)
  return w.finish()
}

function writeBatchRows(w: D1Writer, results: unknown[] | null | undefined): void {
  if (results === null) {
    w.writeU8(0)
    return
  }
  if (!Array.isArray(results)) throw new TypeError('Invalid D1 results')
  w.writeU8(1)
  const first = results[0]
  const columns = isRecord(first) ? Object.keys(first) : []
  if (!columns.length && results.length) throw new TypeError('Invalid D1 columns')
  writeColumns(w, columns)
  w.writeU32(results.length)
  for (const row of results) {
    if (!isRecord(row) || Object.keys(row).length !== columns.length)
      throw new TypeError('Invalid D1 batch row')
    for (const column of columns) {
      if (!Object.hasOwn(row, column)) throw new TypeError('Missing D1 batch column')
      writeD1Value(w, row[column])
    }
  }
}

function writeFailure(result: unknown, requireSuccess: boolean): number | undefined {
  if (!isRecord(result)) return D1_ERR_INTERNAL
  if (result.error || ((requireSuccess || 'success' in result) && result.success !== true)) {
    return classifyD1Error(result.error)
  }
  return undefined
}

function prepare(db: D1DatabaseLike, { sql, params }: D1Statement): D1StatementLike {
  const stmt = db.prepare(sql)
  return params.length > 0 ? stmt.bind(...params) : stmt
}

function directChanges(db: DurableSqlLike): number {
  const cursor = db.exec('SELECT changes()')
  try {
    const [row] = cursor.raw()
    const count = row?.[0]
    if (!isUnsigned(count)) throw new TypeError('Invalid SQLite change count')
    return count
  } finally {
    cursor.close()
  }
}

function runDurableSql(
  storage: DurableStorageLike | undefined,
  body: Uint8Array,
  report?: (error: unknown) => void,
): Uint8Array {
  if (!storage?.sql || !storage.transactionSync)
    throw new MissingBinding('No active SQLite-backed Durable Object')
  const { sql } = storage
  let request: DecodedD1Request | D1BatchRequest
  try {
    request = decodeD1Frame(body)
  } catch {
    return encodeD1Error(D1_ERR_USAGE)
  }
  if (request.kind === D1_KIND_EXEC_RESULT) return encodeD1Error(D1_ERR_USAGE)
  try {
    return storage.transactionSync(() => {
      const w = new D1Writer()
      w.writeU8(D1_ERR_OK)
      if ('statements' in request) {
        w.writeU32(request.statements.length)
        for (const stmt of request.statements) w.writeDurableStatement(sql, request.kind, stmt)
      } else {
        w.writeDurableStatement(sql, request.kind, request)
      }
      return w.finish()
    })
  } catch (error) {
    report?.(error)
    return encodeD1Error(classifyD1Error(error))
  }
}

/** A query whose rows cross to Blood a page at a time, so a large result never sits in memory. */
class DurableCursor {
  private readonly cursor: ReturnType<DurableSqlLike['exec']>
  private readonly rows: Iterator<unknown[]>
  /** Its rows are then over too, which must not read as the end of the result. */
  private failure: Uint8Array | undefined

  constructor(cursor: ReturnType<DurableSqlLike['exec']>) {
    this.cursor = cursor
    this.rows = cursor.raw()[Symbol.iterator]()
  }

  next(count: unknown, report?: (error: unknown) => void): Uint8Array {
    if (!positiveU32(count)) throw new TypeError('Invalid SQL page size')
    if (this.failure) return this.failure
    try {
      const page: unknown[][] = []
      while (page.length < count) {
        const row = this.rows.next()
        if (row.done) break
        page.push(row.value)
      }
      return encodeD1RowsOk(this.cursor.columnNames, page)
    } catch (error) {
      report?.(error)
      this.cursor.close()
      return (this.failure = encodeD1Error(classifyD1Error(error)))
    }
  }

  close(): void {
    this.cursor.close()
  }
}

/** Answers as an Exec does, with the handle in place of the change count. */
function openCursor(
  invocation: Invocation,
  body: Uint8Array,
  report?: (error: unknown) => void,
): Uint8Array {
  const sql = invocation.durable?.storage?.sql
  if (!sql) throw new MissingBinding('No active SQLite-backed Durable Object')
  let request: DecodedD1Request | D1BatchRequest
  try {
    request = decodeD1Frame(body)
  } catch {
    return encodeD1Error(D1_ERR_USAGE)
  }
  if ('statements' in request || request.kind !== D1_KIND_QUERY) return encodeD1Error(D1_ERR_USAGE)
  try {
    const cursor = sql.exec(request.sql, ...durableParams(request.params))
    try {
      const rows = new DurableCursor(cursor)
      ;(invocation.cursors ??= new Set()).add(rows)
      return encodeD1ExecOk(invocation.save(rows).id)
    } catch (error) {
      cursor.close()
      throw error
    }
  } catch (error) {
    report?.(error)
    return encodeD1Error(classifyD1Error(error))
  }
}

function durableParams(params: unknown[]): unknown[] {
  return params.map((value) => (value instanceof Uint8Array ? value.buffer : value))
}

export async function runD1(
  db: D1DatabaseLike,
  reqBytes: Uint8Array,
  report?: (error: unknown) => void,
): Promise<Uint8Array> {
  let decoded: DecodedD1Request | D1BatchRequest
  try {
    decoded = decodeD1Frame(reqBytes)
  } catch {
    return encodeD1Error(D1_ERR_USAGE)
  }

  try {
    if ('statements' in decoded) {
      if (typeof db.batch !== 'function') return encodeD1Error(D1_ERR_USAGE)
      const statements = decoded.statements.map((statement) => prepare(db, statement))
      const results = await db.batch(statements)
      if (!Array.isArray(results) || results.length !== statements.length) {
        return encodeD1Error(D1_ERR_INTERNAL)
      }
      const w = new D1Writer()
      w.writeU8(D1_ERR_OK)
      w.writeU32(results.length)
      for (const result of results) {
        const failure = writeFailure(result, true)
        if (failure !== undefined) {
          report?.(result.error)
          return encodeD1Error(failure)
        }
        writeExecResult(w, result.meta)
        if (decoded.kind === D1_KIND_BATCH_STATS) writeStats(w, result.meta)
        if (decoded.kind !== D1_KIND_BATCH) writeBatchRows(w, result.results)
      }
      return w.finish()
    }

    const stmt = prepare(db, decoded)
    if (
      decoded.kind === D1_KIND_EXEC ||
      decoded.kind === D1_KIND_EXEC_RESULT ||
      decoded.kind === D1_KIND_RUN_STATS
    ) {
      const res = await stmt.run()
      const failure = writeFailure(res, decoded.kind === D1_KIND_RUN_STATS)
      if (failure !== undefined) {
        report?.(res.error)
        return encodeD1Error(failure)
      }
      if (decoded.kind === D1_KIND_RUN_STATS) {
        const w = new D1Writer()
        w.writeU8(D1_ERR_OK)
        writeExecResult(w, res.meta)
        writeStats(w, res.meta)
        writeBatchRows(w, res.results)
        return w.finish()
      }
      return decoded.kind === D1_KIND_EXEC_RESULT
        ? encodeD1ExecResult(res.meta)
        : encodeD1ExecOk(res.meta?.changes)
    }

    const raw = await stmt.raw({ columnNames: true })
    if (!Array.isArray(raw)) return encodeD1Error(D1_ERR_INTERNAL)
    const rows = raw.values()
    const header = rows.next()
    return encodeD1RowsOk(header.done ? [] : header.value, rows)
  } catch (err) {
    report?.(err)
    return encodeD1Error(classifyD1Error(err))
  }
}

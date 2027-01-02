import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { WireReader } from './abi.ts'
import {
  D1_ERR_BUSY,
  D1_ERR_CONNECTION,
  D1_ERR_CONSTRAINT,
  D1_ERR_FOREIGN_KEY,
  D1_ERR_INTERNAL,
  D1_ERR_OK,
  D1_ERR_SYNTAX,
  D1_ERR_TIMEOUT,
  D1_ERR_UNIQUE,
  D1_ERR_USAGE,
  D1_KIND_BATCH,
  D1_KIND_BATCH_RESULTS,
  D1_KIND_BATCH_STATS,
  D1_KIND_RUN_STATS,
  D1_KIND_EXEC,
  D1_KIND_EXEC_RESULT,
  D1_KIND_QUERY,
  D1_KIND_RETURNING,
  type D1DatabaseLike,
  type D1StatementLike,
  WKD1_MAGIC,
  classifyD1Error,
  decodeD1Request,
  encodeD1ExecOk,
  encodeD1RowsOk,
  runD1,
  runD1Call,
} from './d1.ts'
import { Invocation, json, MissingBinding } from './invocation.ts'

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

function buildBatch(...statements: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(9)
  const view = new DataView(header.buffer)
  view.setUint32(0, WKD1_MAGIC, true)
  view.setUint8(4, D1_KIND_BATCH)
  view.setUint32(5, statements.length, true)
  return new Uint8Array([...header, ...statements.flatMap((stmt) => Array.from(stmt.subarray(5)))])
}

function buildBatchResults(...statements: Uint8Array[]): Uint8Array {
  const frame = buildBatch(...statements)
  frame[4] = D1_KIND_BATCH_RESULTS
  return frame
}

function mockD1(result: Awaited<ReturnType<D1StatementLike['run']>> = {}, rows: unknown[][] = []) {
  const stmt = {
    bind: vi.fn<D1StatementLike['bind']>().mockReturnThis(),
    run: vi.fn<D1StatementLike['run']>().mockResolvedValue(result),
    raw: vi.fn<D1StatementLike['raw']>().mockResolvedValue(rows),
  }
  return { prepare: vi.fn<(sql: string) => D1StatementLike>(() => stmt), stmt }
}

function buildBatchStats(...statements: Uint8Array[]): Uint8Array {
  const frame = buildBatch(...statements)
  frame[4] = D1_KIND_BATCH_STATS
  return frame
}

describe('D1 statement statistics', () => {
  it('returns stats and rows from one bound execution including measured zero and false', async () => {
    const query = 'INSERT INTO t VALUES (?) RETURNING id'
    const db = mockD1({
      success: true,
      meta: {
        changes: 1,
        last_row_id: 42,
        rows_read: 0,
        rows_written: 1,
        size_after: 2 ** 40,
        total_attempts: 2,
        changed_db: true,
        duration: 1.25,
        timings: { sql_duration_ms: 0 },
        served_by: 'db-東京',
        served_by_region: 'APAC',
        served_by_primary: false,
      },
      results: [{ id: 42 }],
    })
    const out = await runD1(db, buildD1Request(D1_KIND_RUN_STATS, query, [Uint8Array.of(1, 1)]))
    const r = new WireReader(out, 'WKD1')
    expect(r.readU8()).toBe(D1_ERR_OK)
    expect([r.readU8(), r.readU64(), r.readU8(), r.readU64()]).toEqual([1, 1n, 1, 42n])
    expect(JSON.parse(r.readStr())).toEqual({
      rows_read: 0,
      rows_written: 1,
      size_after: 2 ** 40,
      total_attempts: 2,
      changed_db: true,
      duration_ms: 1.25,
      sql_duration_ms: 0,
      served_by: 'db-東京',
      served_by_region: 'APAC',
      served_by_primary: false,
    })
    expect(r.readU8()).toBe(1)
    expect(out.subarray(r.pos)).toEqual(encodeD1RowsOk(['id'], [[42]]).subarray(1))
    expect(db.prepare).toHaveBeenCalledExactlyOnceWith(query)
    expect(db.stmt.bind).toHaveBeenCalledExactlyOnceWith(1)
    expect(db.stmt.run).toHaveBeenCalledOnce()
    expect(db.stmt.raw).not.toHaveBeenCalled()
  })

  it('keeps invalid counters and durations absent without losing the statement result', async () => {
    const db = mockD1({
      success: true,
      meta: {
        rows_read: -1,
        rows_written: 1.5,
        size_after: 2 ** 53,
        total_attempts: 0,
        duration: Number.NaN,
        timings: { sql_duration_ms: -1 },
        changed_db: false,
      },
      results: null,
    })
    const out = await runD1(db, buildD1Request(D1_KIND_RUN_STATS, 'DELETE FROM t WHERE 0'))
    const r = new WireReader(out, 'WKD1')
    expect([r.readU8(), r.readU8(), r.readU8()]).toEqual([D1_ERR_OK, 0, 0])
    expect(JSON.parse(r.readStr())).toEqual({ changed_db: false })
    expect(r.readU8()).toBe(0)
    expect(r.pos).toBe(out.length)
  })

  it('keeps stats in session batch order and preserves null and empty row sets', async () => {
    const batch = vi.fn<NonNullable<D1DatabaseLike['batch']>>().mockResolvedValue([
      { success: true, meta: { rows_written: 1 }, results: null },
      { success: true, results: [] },
      { success: true, meta: { rows_read: Number.MAX_SAFE_INTEGER }, results: [{ n: 2 }] },
    ])
    const session = { ...mockD1(), batch, getBookmark: () => null }
    const ctx = new Invocation({})
    const sql = ['UPDATE t SET n = 2', 'SELECT n FROM t WHERE 0', 'SELECT n FROM t']
    const req = buildBatchStats(...sql.map((s) => buildD1Request(D1_KIND_EXEC, s)))
    const out = await runD1Call('d1.run', ctx.save(session), req, ctx)
    expect(batch).toHaveBeenCalledExactlyOnceWith([session.stmt, session.stmt, session.stmt])
    expect(session.prepare.mock.calls.flat()).toEqual(sql)
    expect(session.stmt.run).not.toHaveBeenCalled()
    expect(session.stmt.raw).not.toHaveBeenCalled()
    const r = new WireReader(out, 'WKD1')
    expect(r.readU8()).toBe(D1_ERR_OK)
    expect(r.readU32()).toBe(3)
    const readStats = () => {
      expect([r.readU8(), r.readU8()]).toEqual([0, 0])
      const stats: unknown = JSON.parse(r.readStr())
      return stats
    }
    expect(readStats()).toEqual({ rows_written: 1 })
    expect(r.readU8()).toBe(0)
    expect(readStats()).toEqual({})
    expect([r.readU8(), r.readU32(), r.readU32()]).toEqual([1, 0, 0])
    expect(readStats()).toEqual({ rows_read: Number.MAX_SAFE_INTEGER })
    expect(r.readU8()).toBe(1)
    expect(out.subarray(r.pos)).toEqual(encodeD1RowsOk(['n'], [[2]]).subarray(1))
  })

  it('never replays a failed write or exposes partial results after a batch failure', async () => {
    const failure = { success: false, error: 'UNIQUE constraint failed: t.id' }
    const db = mockD1(failure)
    const write = buildD1Request(D1_KIND_RUN_STATS, 'INSERT INTO t VALUES (1)')
    expect(await runD1(db, write)).toEqual(Uint8Array.of(D1_ERR_UNIQUE))
    expect(db.stmt.run).toHaveBeenCalledOnce()
    const batch = vi
      .fn<NonNullable<D1DatabaseLike['batch']>>()
      .mockResolvedValue([{ success: true, meta: { rows_written: 1 }, results: null }, failure])
    expect(await runD1({ ...db, batch }, buildBatchStats(write, write))).toEqual(
      Uint8Array.of(D1_ERR_UNIQUE),
    )
    expect(batch).toHaveBeenCalledOnce()
    expect(db.stmt.run).toHaveBeenCalledOnce()
    expect(db.stmt.raw).not.toHaveBeenCalled()
  })
})

describe('D1 sessions', () => {
  it.each(['first-primary', 'first-unconstrained', 'opaque:♥/+='])(
    'forwards %s and reads the live bookmark',
    async (constraint) => {
      const getBookmark = vi
        .fn<() => string | null>()
        .mockReturnValueOnce(null)
        .mockReturnValue('next')
      const session = { ...mockD1({ meta: { changes: 1 } }, [['id'], [1]]), getBookmark }
      const db = {
        ...mockD1(),
        withSession: vi.fn<NonNullable<D1DatabaseLike['withSession']>>(() => session),
      }
      const invocation = new Invocation({ DB: db })
      const empty = new Uint8Array()
      const handle = { id: 1 }
      expect(
        await runD1Call('d1.withSession', { binding: 'DB', constraint }, empty, invocation),
      ).toEqual(json(handle))
      expect(db.withSession).toHaveBeenCalledExactlyOnceWith(constraint)
      expect(await runD1Call('d1.getBookmark', handle, empty, invocation)).toEqual(json(null))
      const insert = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (?)', [
        new Uint8Array([1, 1]),
      ])
      expect(await runD1Call('d1.run', handle, insert, invocation)).toEqual(encodeD1ExecOk(1))
      expect(session.stmt.bind).toHaveBeenCalledExactlyOnceWith(1)
      const select = buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t')
      expect(await runD1Call('d1.run', handle, select, invocation)).toEqual(
        encodeD1RowsOk(['id'], [[1]]),
      )
      expect(await runD1Call('d1.getBookmark', handle, empty, invocation)).toEqual(json('next'))
      expect(session.prepare).toHaveBeenCalledTimes(2)
      expect(db.prepare).not.toHaveBeenCalled()
      expect(db.withSession).toHaveBeenCalledTimes(1)
    },
  )

  it('uses the selected session for batch and propagates WKD1 failures without fallback', async () => {
    const batch = vi
      .fn<NonNullable<D1DatabaseLike['batch']>>()
      .mockRejectedValue(new Error('UNIQUE constraint failed'))
    const session = { ...mockD1(), batch, getBookmark: () => null }
    const db = { ...mockD1(), withSession: () => session }
    const invocation = new Invocation({ DB: db })
    const args = { binding: 'DB', constraint: 'first-primary' }
    await runD1Call('d1.withSession', args, new Uint8Array(), invocation)
    const stmt = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (1)')
    const result = await runD1Call('d1.run', { id: 1 }, buildBatch(stmt, stmt), invocation)
    expect(result).toEqual(new Uint8Array([D1_ERR_UNIQUE]))
    expect(batch).toHaveBeenCalledExactlyOnceWith([session.stmt, session.stmt])
    expect(db.prepare).not.toHaveBeenCalled()
  })

  it('rejects unsupported bindings, malformed arguments and handles outside the invocation', async () => {
    const db = {
      ...mockD1(),
      withSession: vi.fn<NonNullable<D1DatabaseLike['withSession']>>(() => ({
        ...mockD1(),
        getBookmark: () => null,
      })),
    }
    const invocation = new Invocation({ DB: db, LEGACY: mockD1() })
    const empty = new Uint8Array()
    const args = { binding: 'DB', constraint: 'first-primary' }
    await expect(
      runD1Call('d1.withSession', { ...args, binding: 'LEGACY' }, empty, invocation),
    ).rejects.toThrow(MissingBinding)
    expect(db.withSession).not.toHaveBeenCalled()
    await runD1Call('d1.withSession', args, empty, invocation)
    await expect(
      runD1Call('d1.getBookmark', { id: 1 }, empty, new Invocation({ DB: db })),
    ).rejects.toThrow('Unknown value')
    const unrelated = invocation.save(db)
    await expect(runD1Call('d1.run', unrelated, empty, invocation)).rejects.toThrow(TypeError)
  })
})

function cursor(
  columns: string[] = [],
  rows: unknown[][] = [],
  rowsWritten = 0,
  rowsRead?: number,
) {
  return {
    columnNames: columns,
    raw: (): Iterable<unknown[]> => rows.values(),
    rowsWritten,
    rowsRead,
    close: vi.fn<() => void>(),
  }
}

function durableFixture(databaseSize?: number) {
  const ctx = new Invocation({ DB: mockD1() })
  const exec = vi.fn<(sql: string, ...args: unknown[]) => ReturnType<typeof cursor>>()
  const events: string[] = []
  ctx.durable = {
    id: { toString: () => 'f'.repeat(64) },
    storage: {
      sql: { exec, databaseSize },
      transactionSync<T>(callback: () => T): T {
        events.push('begin')
        try {
          const value = callback()
          if (value instanceof Promise) throw new Error('async transaction')
          events.push('commit')
          return value
        } catch (error) {
          events.push('rollback')
          throw error
        }
      },
    },
  }
  const run = (body: Uint8Array) => runD1Call('d1.durable', { binding: 'DB' }, body, ctx)
  return { ctx, events, exec, run }
}

describe('SQLite-backed Durable Objects', () => {
  it('requires the active object and transaction support before executing SQL', async () => {
    const { ctx, exec, run } = durableFixture()
    const request = buildD1Request(D1_KIND_EXEC, 'DELETE FROM t')
    ctx.durable = { id: {}, storage: { sql: { exec } } }
    await expect(run(request)).rejects.toThrow(MissingBinding)
    ctx.durable = { id: {} }
    await expect(run(request)).rejects.toThrow(MissingBinding)
    ctx.durable = undefined
    await expect(run(request)).rejects.toThrow(MissingBinding)
    expect(exec).not.toHaveBeenCalled()
  })

  it('checks the complete frame before starting a transaction', async () => {
    const { events, exec, run } = durableFixture()
    const write = buildD1Request(D1_KIND_EXEC, 'DELETE FROM t')
    const batch = buildBatch(write, write)
    const frames = [
      batch.subarray(0, -1),
      Uint8Array.of(...batch, 0),
      buildBatch(write, buildD1Request(D1_KIND_QUERY, 'SELECT ?', [Uint8Array.of(6)])),
      buildD1Request(D1_KIND_EXEC_RESULT, 'DELETE FROM t'),
      buildD1Request(D1_KIND_RUN_STATS, 'DELETE FROM t').subarray(0, -1),
      buildBatchStats(write).subarray(0, -1),
    ]
    const results = await Promise.all(frames.map(run))
    for (const result of results) expect(result).toEqual(Uint8Array.of(D1_ERR_USAGE))
    expect(exec).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it.each([66, 3000])(
    'samples SQLite counters after reading a %i-character row and before closing the cursor',
    async (length) => {
      const { exec, run } = durableFixture(65_536)
      const statement = 'UPDATE t SET n = n + 1 RETURNING n'
      const result = cursor(['n'], [], 4)
      const payload = '茶'.repeat(length)
      let read = 0
      exec
        .mockReturnValueOnce({
          ...result,
          *raw() {
            yield [payload]
            read = 12
          },
          get rowsRead() {
            expect(result.close).not.toHaveBeenCalled()
            return read
          },
        })
        .mockReturnValueOnce(cursor(['changes()'], [[1]]))
      const out = await run(buildD1Request(D1_KIND_RUN_STATS, statement))
      const reader = new WireReader(out, 'WKD1')
      expect([reader.readU8(), reader.readU8(), reader.readU64(), reader.readU8()]).toEqual([
        0,
        1,
        1n,
        0,
      ])
      expect(JSON.parse(reader.readStr())).toEqual({
        rows_read: 12,
        rows_written: 4,
        size_after: 65_536,
      })
      expect(reader.readU8()).toBe(1)
      expect(out.subarray(reader.pos)).toEqual(encodeD1RowsOk(['n'], [[payload]]).subarray(1))
      expect(exec.mock.calls).toEqual([[statement], ['SELECT changes()']])
      expect(result.close).toHaveBeenCalledOnce()
    },
  )

  it('keeps per-statement counters aligned and rolls back the full batch on an encoding error', async () => {
    const { events, exec, run } = durableFixture()
    const first = buildD1Request(D1_KIND_EXEC, 'UPDATE t SET n = 1')
    const second = buildD1Request(D1_KIND_QUERY, 'SELECT n FROM t')
    const batch = buildBatchStats(first, second)
    exec.mockReturnValueOnce(cursor([], [], 0, 0)).mockReturnValueOnce(cursor(['n'], [[2]], 0, 9))
    const out = await run(batch)
    const reader = new WireReader(out, 'WKD1')
    expect([reader.readU8(), reader.readU32()]).toEqual([0, 2])
    const readStats = () => {
      expect([reader.readU8(), reader.readU64(), reader.readU8()]).toEqual([1, 0n, 0])
      const stats: unknown = JSON.parse(reader.readStr())
      return stats
    }
    expect(readStats()).toEqual({ rows_read: 0, rows_written: 0 })
    expect([reader.readU8(), reader.readU32(), reader.readU32()]).toEqual([1, 0, 0])
    expect(readStats()).toEqual({ rows_read: 9, rows_written: 0 })
    expect(reader.readU8()).toBe(1)
    expect(out.subarray(reader.pos)).toEqual(encodeD1RowsOk(['n'], [[2]]).subarray(1))
    const bad = cursor(['n'], [[1, 2]])
    exec.mockReturnValueOnce(cursor()).mockReturnValueOnce(bad)
    expect(await run(batch)).toEqual(Uint8Array.of(D1_ERR_INTERNAL))
    expect(bad.close).toHaveBeenCalledOnce()
    expect(events).toEqual(['begin', 'commit', 'begin', 'rollback'])
  })

  it('preserves raw column order, empty results and binary bindings', async () => {
    const { events, exec, run } = durableFixture()
    const columns = ['x', 'x', '2', '1']
    const bytes = Uint8Array.of(0, 255)
    const rows = [[bytes.buffer, null, 1.25, '東京']]
    const returning = cursor(columns, rows, 1)
    const empty = cursor(columns)
    exec.mockReturnValueOnce(returning).mockReturnValueOnce(empty)
    const query = 'INSERT INTO t VALUES (?) RETURNING *'
    const request = buildD1Request(D1_KIND_RETURNING, query, [
      Uint8Array.of(5, 2, 0, 0, 0, ...bytes),
    ])
    expect(await run(request)).toEqual(encodeD1RowsOk(columns, rows))
    expect(exec.mock.calls).toStrictEqual([[query, bytes.buffer]])
    expect(await run(buildD1Request(D1_KIND_QUERY, 'SELECT * FROM t WHERE 0'))).toEqual(
      encodeD1RowsOk(columns, []),
    )
    expect(returning.close).toHaveBeenCalledOnce()
    expect(empty.close).toHaveBeenCalledOnce()
    expect(events).toEqual(['begin', 'commit', 'begin', 'commit'])
  })

  it('encodes each row before advancing the cursor, including after the writer grows', async () => {
    const { exec, run } = durableFixture()
    const columns = ['id', 'payload']
    const data = new Uint8Array(8192)
    const rows = cursor(columns, [], 2)
    const values = function* () {
      data[0] = 42
      yield [1, data.buffer]
      data[0] = 99
      yield [2, data.buffer]
      data[0] = 0
    }
    const statement = buildD1Request(D1_KIND_RETURNING, 'UPDATE t SET id=id RETURNING *')
    const expected = encodeD1RowsOk(columns, [
      [1, data.with(0, 42)],
      [2, data.with(0, 99)],
    ])
    exec.mockReturnValueOnce({ ...rows, raw: values })
    expect(await run(statement)).toEqual(expected)
    exec
      .mockReturnValueOnce({ ...rows, raw: values })
      .mockReturnValueOnce(cursor(['changes()'], [[2]]))
    const slot = [1, ...encodeD1ExecOk(2).subarray(1), 0, 1]
    expect(await run(buildBatchResults(statement))).toEqual(
      Uint8Array.of(0, 1, 0, 0, 0, ...slot, ...expected.subarray(1)),
    )
    expect(rows.close).toHaveBeenCalledTimes(2)
  })

  it.each([0, 1, 4, 5])('pages through %i rows two at a time, each of them once', async (count) => {
    const { ctx, exec } = durableFixture()
    const values = Array.from({ length: count }, (_, i) => [i])
    const source = cursor(['id'], values)
    exec.mockReturnValueOnce(source)
    await runD1Call('d1.cursor', {}, buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t'), ctx)
    const next = () => runD1Call('d1.cursorRows', { id: 1, count: 2 }, new Uint8Array(), ctx)
    const pages = Math.ceil(count / 2)
    const all = await Promise.all(Array.from({ length: pages + 1 }, next))
    const expected = Array.from({ length: pages + 1 }, (_, i) => values.slice(i * 2, i * 2 + 2))
    expect(all).toEqual(expected.map((page) => encodeD1RowsOk(['id'], page)))
    await runD1Call('d1.cursorClose', { id: 1 }, new Uint8Array(), ctx)
    expect(source.close).toHaveBeenCalledOnce()
  })

  it('repeats the failure of a query that broke off, and closes it', async () => {
    const { ctx, exec } = durableFixture()
    const source = cursor(['id'], [])
    source.raw = function* () {
      yield [1]
      throw new Error('database is locked')
    }
    exec.mockReturnValueOnce(source)
    await runD1Call('d1.cursor', {}, buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t'), ctx)
    const next = () => runD1Call('d1.cursorRows', { id: 1, count: 2 }, new Uint8Array(), ctx)
    const failure = await next()
    expect(failure[0]).not.toBe(0)
    expect(await next()).toEqual(failure)
    expect(source.close).toHaveBeenCalledOnce()
  })

  it('closes what a trap left open, and nothing twice', async () => {
    const { ctx, exec } = durableFixture()
    const [left, closed] = [cursor(['id'], [[1]]), cursor(['id'], [[1]])]
    exec.mockReturnValueOnce(left).mockReturnValueOnce(closed)
    const open = () =>
      runD1Call('d1.cursor', {}, buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t'), ctx)
    const entry = ctx.runEntry(async () => {
      await open()
      await open()
      await runD1Call('d1.cursorClose', { id: 2 }, new Uint8Array(), ctx)
      throw new Error('trap')
    })
    await expect(entry).rejects.toThrow('trap')
    expect(left.close).toHaveBeenCalledOnce()
    expect(closed.close).toHaveBeenCalledOnce()
  })

  it('opens a cursor only for a query', async () => {
    const { ctx, exec } = durableFixture()
    const write = buildD1Request(D1_KIND_EXEC, 'DELETE FROM t')
    expect(await runD1Call('d1.cursor', {}, write, ctx)).toEqual(Uint8Array.of(D1_ERR_USAGE))
    expect(exec).not.toHaveBeenCalled()
  })

  it('closes a cursor whose rows cannot be read', async () => {
    const { ctx, exec } = durableFixture()
    const source = cursor(['id'])
    const raw = vi.fn<() => Iterable<unknown[]>>().mockImplementation(() => {
      throw new Error('database is locked')
    })
    exec.mockReturnValueOnce({ ...source, raw })
    const query = buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t')
    expect(await runD1Call('d1.cursor', {}, query, ctx)).toEqual(Uint8Array.of(D1_ERR_BUSY))
    expect(source.close).toHaveBeenCalledOnce()
  })

  it('closes a failed iterator and rolls back before reading another slot', async () => {
    const { events, exec, run } = durableFixture()
    const first = cursor(['id'])
    exec.mockReturnValueOnce({
      ...first,
      *raw() {
        yield [1]
        throw new Error('database is locked')
      },
    })
    const update = buildD1Request(D1_KIND_RETURNING, 'UPDATE t SET id=id RETURNING id')
    expect(await run(buildBatchResults(update, update))).toEqual(Uint8Array.of(D1_ERR_BUSY))
    expect(first.close).toHaveBeenCalledOnce()
    expect(exec).toHaveBeenCalledOnce()
    expect(events).toEqual(['begin', 'rollback'])
  })

  it('counts direct changes independently of index writes and preserves zero', async () => {
    const { exec, run } = durableFixture()
    const count = cursor(['changes()'], [[1]])
    exec
      .mockReturnValueOnce(cursor([], [], 4))
      .mockReturnValueOnce(count)
      .mockReturnValueOnce(cursor())
    const write = buildD1Request(D1_KIND_EXEC, 'DELETE FROM t WHERE id=4')
    expect(await run(write)).toEqual(encodeD1ExecOk(1))
    expect(exec).toHaveBeenNthCalledWith(2, 'SELECT changes()')
    expect(count.close).toHaveBeenCalledOnce()
    expect(await run(write)).toEqual(encodeD1ExecOk(0))
    expect(exec).toHaveBeenCalledTimes(3)
  })

  it('writes all batch slots in order inside one synchronous transaction', async () => {
    const { events, exec, run } = durableFixture()
    const write = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (7)')
    const read = buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t')
    exec
      .mockReturnValueOnce(cursor([], [], 1))
      .mockReturnValueOnce(cursor(['changes()'], [[1]]))
      .mockReturnValueOnce(cursor(['id'], [[7]]))
    const changedOne = [1, ...encodeD1ExecOk(1).subarray(1), 0]
    const changedNone = [1, ...encodeD1ExecOk(0).subarray(1), 0]
    const slots = [
      ...changedOne,
      1,
      ...encodeD1RowsOk([], []).subarray(1),
      ...changedNone,
      1,
      ...encodeD1RowsOk(['id'], [[7]]).subarray(1),
    ]
    expect(await run(buildBatchResults(write, read))).toEqual(
      Uint8Array.of(0, 2, 0, 0, 0, ...slots),
    )
    expect(events).toEqual(['begin', 'commit'])
    exec.mockReturnValueOnce(cursor())
    expect(await run(buildBatch(write))).toEqual(Uint8Array.of(0, 1, 0, 0, 0, ...changedNone))
    expect(events).toEqual(['begin', 'commit', 'begin', 'commit'])
  })

  it('rolls back on a later SQL error or an unencodable result and closes both cursors', async () => {
    const { events, exec, run } = durableFixture()
    const write = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (1)')
    const first = cursor()
    const invalid = cursor(['id'], [[1, 2]])
    exec.mockReturnValueOnce(first).mockImplementationOnce(() => {
      throw new Error('UNIQUE constraint failed: t.id')
    })
    expect(await run(buildBatch(write, write))).toEqual(Uint8Array.of(D1_ERR_UNIQUE))
    expect(first.close).toHaveBeenCalledOnce()
    exec.mockReturnValueOnce(cursor()).mockReturnValueOnce(invalid)
    expect(await run(buildBatchResults(write, write))).toEqual(Uint8Array.of(D1_ERR_INTERNAL))
    expect(invalid.close).toHaveBeenCalledOnce()
    expect(events).toEqual(['begin', 'rollback', 'begin', 'rollback'])
  })
})

describe('WKD1 D1 wire contract', () => {
  it('stays in sync with pkg/d1/src/wire.blood constants', async () => {
    const src = await readFile(resolve(here, '../pkg/d1/src/wire.blood'), 'utf8')
    expect(WKD1_MAGIC).toBe(parseBloodConst(src, 'WKD1_MAGIC'))
    expect(D1_KIND_BATCH).toBe(parseBloodConst(src, 'D1_KIND_BATCH'))
    expect(D1_KIND_BATCH_RESULTS).toBe(parseBloodConst(src, 'D1_KIND_BATCH_RESULTS'))
    expect(D1_KIND_RUN_STATS).toBe(parseBloodConst(src, 'D1_KIND_RUN_STATS'))
    expect(D1_KIND_BATCH_STATS).toBe(parseBloodConst(src, 'D1_KIND_BATCH_STATS'))
    expect(D1_KIND_EXEC).toBe(parseBloodConst(src, 'D1_KIND_EXEC'))
    expect(D1_KIND_EXEC_RESULT).toBe(parseBloodConst(src, 'D1_KIND_EXEC_RESULT'))
    expect(D1_KIND_QUERY).toBe(parseBloodConst(src, 'D1_KIND_QUERY'))
    expect(D1_KIND_RETURNING).toBe(parseBloodConst(src, 'D1_KIND_RETURNING'))
    expect(D1_ERR_OK).toBe(parseBloodConst(src, 'D1_ERR_OK'))
    expect(D1_ERR_UNIQUE).toBe(parseBloodConst(src, 'D1_ERR_UNIQUE'))
    expect(D1_ERR_FOREIGN_KEY).toBe(parseBloodConst(src, 'D1_ERR_FOREIGN_KEY'))
    expect(D1_ERR_CONSTRAINT).toBe(parseBloodConst(src, 'D1_ERR_CONSTRAINT'))
    expect(D1_ERR_SYNTAX).toBe(parseBloodConst(src, 'D1_ERR_SYNTAX'))
    expect(D1_ERR_BUSY).toBe(parseBloodConst(src, 'D1_ERR_BUSY'))
    expect(D1_ERR_USAGE).toBe(parseBloodConst(src, 'D1_ERR_USAGE'))
    expect(D1_ERR_INTERNAL).toBe(parseBloodConst(src, 'D1_ERR_INTERNAL'))
    expect(D1_ERR_CONNECTION).toBe(parseBloodConst(src, 'D1_ERR_CONNECTION'))
    expect(D1_ERR_TIMEOUT).toBe(parseBloodConst(src, 'D1_ERR_TIMEOUT'))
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

    const realP = new Uint8Array(9)
    realP[0] = 3
    new DataView(realP.buffer).setFloat64(1, -1.5, true)
    const sql = 'SELECT ?1, ?2, ?3, ?4, ?5, ?6'
    const req = buildD1Request(D1_KIND_QUERY, sql, [
      new Uint8Array([0]),
      new Uint8Array([1, 1]),
      intP,
      realP,
      txtP,
      new Uint8Array([5, 2, 0, 0, 0, 0, 255]),
    ])
    const decoded = decodeD1Request(req)
    expect(decoded.kind).toBe(D1_KIND_QUERY)
    expect(decoded.sql).toBe(sql)
    expect(decoded.params).toEqual([null, 1, 42, -1.5, 'hi', new Uint8Array([0, 255])])
  })

  it('preserves leading U+FEFF in length-prefixed SQL and text without accepting malformed UTF-8', () => {
    const sql = '\uFEFFSELECT ?'
    const text = new Uint8Array([4, 4, 0, 0, 0, 0xef, 0xbb, 0xbf, 65])
    const request = buildD1Request(D1_KIND_QUERY, sql, [text])
    expect(decodeD1Request(request)).toEqual({ kind: D1_KIND_QUERY, sql, params: ['\uFEFFA'] })
    request[request.length - 1] = 0xff
    expect(() => decodeD1Request(request)).toThrow(/utf-?8/iu)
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

  it('reads changes and last_row_id from a single prepared, bound execution', async () => {
    const db = mockD1({ meta: { changes: 2, last_row_id: 2 ** 40 } })
    const sql = 'INSERT INTO t VALUES (?)'
    const blob = new Uint8Array([5, 2, 0, 0, 0, 0, 255])
    const memory = new WebAssembly.Memory({ initial: 1 })
    const frame = buildD1Request(D1_KIND_EXEC_RESULT, sql, [blob])
    const request = new Uint8Array(memory.buffer, 17, frame.length)
    request.set(frame)
    const pending = runD1(db, request)
    request.fill(0)
    memory.grow(1)
    const out = await pending
    expect(db.prepare).toHaveBeenCalledExactlyOnceWith(sql)
    expect(db.stmt.bind).toHaveBeenCalledExactlyOnceWith(new Uint8Array([0, 255]))
    expect(db.stmt.run).toHaveBeenCalledTimes(1)
    expect(db.stmt.raw).not.toHaveBeenCalled()
    expect(out.byteLength).toBe(19)
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
    expect([out[0], out[1], out[10]]).toEqual([D1_ERR_OK, 1, 1])
    expect(view.getBigInt64(2, true)).toBe(2n)
    expect(view.getBigInt64(11, true)).toBe(2n ** 40n)
  })

  it('distinguishes unavailable metadata from zero and keeps the old Exec layout', async () => {
    const req = buildD1Request(D1_KIND_EXEC_RESULT, 'UPDATE t SET x=1')
    expect(await runD1(mockD1(), req)).toEqual(new Uint8Array([0, 0, 0]))
    const noId = mockD1({ meta: { changes: 0, last_row_id: Number.MAX_SAFE_INTEGER + 1 } })
    expect(await runD1(noId, req)).toEqual(new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    const noCount = mockD1({ meta: { last_row_id: 0 } })
    expect(await runD1(noCount, req)).toEqual(new Uint8Array([0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]))
    const db = mockD1({ meta: { changes: 3, last_row_id: 4 } })
    expect(await runD1(db, buildD1Request(D1_KIND_EXEC, 'DELETE FROM t'))).toEqual(
      encodeD1ExecOk(3),
    )
  })

  it.each([D1_KIND_EXEC, D1_KIND_EXEC_RESULT])(
    'does not turn a resolved D1 write failure into a success for kind %i',
    async (kind) => {
      const failure = {
        success: false,
        error: 'UNIQUE constraint failed: todos.id',
        meta: { changes: 1 },
      }
      const db = mockD1(failure)
      const out = await runD1(db, buildD1Request(kind, 'INSERT INTO todos VALUES (1)'))
      expect(out).toEqual(new Uint8Array([D1_ERR_UNIQUE]))
      expect(db.stmt.run).toHaveBeenCalledOnce()
      expect(db.stmt.raw).not.toHaveBeenCalled()
    },
  )

  it('reports a failed metadata execution without retrying', async () => {
    const db = mockD1()
    db.stmt.run.mockRejectedValue(new Error('UNIQUE constraint failed: t.id'))
    const out = await runD1(db, buildD1Request(D1_KIND_EXEC_RESULT, 'INSERT INTO t VALUES (1)'))
    expect(out).toEqual(new Uint8Array([D1_ERR_UNIQUE]))
    expect(db.stmt.run).toHaveBeenCalledTimes(1)
  })

  it('prepares ordered statements once and sends bound handles in one D1 batch', async () => {
    const first = mockD1().stmt
    const bound = mockD1().stmt
    const second = mockD1().stmt
    first.bind.mockReturnValue(bound)
    const prepare = vi
      .fn<D1DatabaseLike['prepare']>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second)
    const batch = vi.fn<NonNullable<D1DatabaseLike['batch']>>().mockResolvedValue([
      { success: true, meta: { changes: 1, last_row_id: 2 ** 40 } },
      { success: true, meta: { changes: 0, last_row_id: 2 ** 53 } },
    ])
    const sql = 'INSERT INTO t VALUES(?, ?, ?)'
    const req = buildBatch(
      buildD1Request(D1_KIND_EXEC, sql, [
        new Uint8Array([1, 1]),
        new Uint8Array([0]),
        new Uint8Array([5, 2, 0, 0, 0, 0, 255]),
      ]),
      buildD1Request(D1_KIND_EXEC, 'DELETE FROM t WHERE 0'),
    )
    const out = await runD1({ prepare, batch }, req)
    expect(prepare.mock.calls).toEqual([[sql], ['DELETE FROM t WHERE 0']])
    expect(first.bind).toHaveBeenCalledExactlyOnceWith(1, null, new Uint8Array([0, 255]))
    expect(second.bind).not.toHaveBeenCalled()
    expect(batch).toHaveBeenCalledExactlyOnceWith([bound, second])
    for (const stmt of [first, bound, second]) {
      expect(stmt.run).not.toHaveBeenCalled()
      expect(stmt.raw).not.toHaveBeenCalled()
    }
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
    expect(out.byteLength).toBe(33)
    expect(view.getUint32(1, true)).toBe(2)
    expect([out[0], out[5], out[14], out[23], out[32]]).toEqual([D1_ERR_OK, 1, 1, 1, 0])
    expect(view.getBigInt64(6, true)).toBe(1n)
    expect(view.getBigInt64(15, true)).toBe(2n ** 40n)
    expect(view.getBigInt64(24, true)).toBe(0n)
  })

  it('preserves null, empty and populated row sets in one ordered session batch', async () => {
    const batch = vi.fn<NonNullable<D1DatabaseLike['batch']>>().mockResolvedValue([
      { success: true, meta: { changes: 1 }, results: null },
      { success: true, results: [] },
      {
        success: true,
        results: [
          { id: 1, body: [0, 255], title: '雪' },
          { title: null, body: [], id: 2 },
        ],
      },
    ])
    const session = { ...mockD1(), batch, getBookmark: () => null }
    const db = { ...mockD1(), withSession: () => session }
    const invocation = new Invocation({ DB: db })
    await runD1Call(
      'd1.withSession',
      { binding: 'DB', constraint: 'first-primary' },
      new Uint8Array(),
      invocation,
    )
    const frame = buildBatchResults(
      buildD1Request(D1_KIND_EXEC, 'INSERT INTO t(id) VALUES(2)'),
      buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t WHERE 0'),
      buildD1Request(D1_KIND_QUERY, 'SELECT id, body, title FROM t ORDER BY id'),
    )
    const result = await runD1Call('d1.run', { id: 1 }, frame, invocation)
    const rows = encodeD1RowsOk(
      ['id', 'body', 'title'],
      [
        [1, Uint8Array.of(0, 255), '雪'],
        [2, new Uint8Array(), null],
      ],
    )
    expect(result).toEqual(
      Uint8Array.of(
        D1_ERR_OK,
        3,
        0,
        0,
        0,
        1,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        1,
        ...encodeD1RowsOk([], []).subarray(1),
        0,
        0,
        1,
        ...rows.subarray(1),
      ),
    )
    expect(batch).toHaveBeenCalledExactlyOnceWith([session.stmt, session.stmt, session.stmt])
    expect(session.stmt.run).not.toHaveBeenCalled()
    expect(session.stmt.raw).not.toHaveBeenCalled()
    expect(db.prepare).not.toHaveBeenCalled()
  })

  it('never exposes partial rows or replays a write on invalid batch results', async () => {
    const first = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (1)')
    const second = buildD1Request(D1_KIND_QUERY, 'SELECT id FROM t')
    const req = buildBatchResults(first, second)
    const malformed = [
      undefined,
      [null],
      [[]],
      [{}],
      [{ id: 1 }, { other: 2 }],
      [{ id: 1 }, { id: 2, other: 3 }],
      [{ id: NaN }],
      [{ id: [256] }],
      [{ constructor: 1 }, { id: 2 }],
    ]
    await Promise.all(
      malformed.map(async (results) => {
        const batch = vi.fn<NonNullable<D1DatabaseLike['batch']>>().mockResolvedValue([
          { success: true, results: [{ id: 1 }] },
          { success: true, results },
        ])
        const db = { ...mockD1(), batch }
        expect(await runD1(db, req)).toEqual(Uint8Array.of(D1_ERR_INTERNAL))
        expect(batch).toHaveBeenCalledOnce()
        expect(db.stmt.run).not.toHaveBeenCalled()
        expect(db.stmt.raw).not.toHaveBeenCalled()
      }),
    )
  })

  it('keeps row payloads out of metadata-only batch responses', async () => {
    const batch = vi.fn<NonNullable<D1DatabaseLike['batch']>>().mockResolvedValue([
      {
        success: true,
        get results(): never {
          throw new Error('unexpected row access')
        },
      },
    ])
    const req = buildBatch(buildD1Request(D1_KIND_EXEC, 'DELETE FROM t'))
    expect(await runD1({ ...mockD1(), batch }, req)).toEqual(
      Uint8Array.of(D1_ERR_OK, 1, 0, 0, 0, 0, 0),
    )
  })

  it('rejects invalid batches before preparing even the first statement', async () => {
    const db = { ...mockD1(), batch: vi.fn<NonNullable<D1DatabaseLike['batch']>>() }
    const first = buildD1Request(D1_KIND_EXEC, 'DELETE FROM t')
    const req = buildBatch(first, first)
    const invalid = [buildBatch(), new Uint8Array([...req, 0])]
    for (let i = 0; i < req.length; i++) invalid.push(req.subarray(0, i))
    for (const param of [new Uint8Array([6]), new Uint8Array([1, 2])]) {
      invalid.push(buildBatch(first, buildD1Request(D1_KIND_EXEC, 'UPDATE t SET x=?', [param])))
    }
    const responses = await Promise.all(invalid.map((frame) => runD1(db, frame)))
    for (const response of responses) expect(response).toEqual(new Uint8Array([D1_ERR_USAGE]))
    expect(db.prepare).not.toHaveBeenCalled()
    expect(db.batch).not.toHaveBeenCalled()
    const unsupported = mockD1()
    expect(await runD1(unsupported, req)).toEqual(new Uint8Array([D1_ERR_USAGE]))
    expect(unsupported.prepare).not.toHaveBeenCalled()
  })

  it('never retries a failed batch or returns partial metadata', async () => {
    const stmt = buildD1Request(D1_KIND_EXEC, 'INSERT INTO t VALUES (1)')
    const req = buildBatch(stmt, stmt)
    const batch = vi
      .fn<NonNullable<D1DatabaseLike['batch']>>()
      .mockRejectedValueOnce(new Error('UNIQUE constraint failed: t.id'))
      .mockResolvedValueOnce([{ success: true }])
      .mockResolvedValueOnce([
        { success: true },
        { success: false, error: 'CHECK constraint failed' },
      ])
    const db = { ...mockD1(), batch }
    expect(await runD1(db, req)).toEqual(new Uint8Array([D1_ERR_UNIQUE]))
    expect(await runD1(db, req)).toEqual(new Uint8Array([D1_ERR_INTERNAL]))
    expect(await runD1(db, req)).toEqual(new Uint8Array([D1_ERR_CONSTRAINT]))
    expect(batch).toHaveBeenCalledTimes(3)
    expect(db.stmt.run).not.toHaveBeenCalled()
  })

  it('preserves column order, duplicate names and positional BLOB values', async () => {
    const columns = ['z', 'a', 'a', 'b']
    const bytes = new Uint8Array([0, 128, 255])
    const rows = [columns, [-2, 1.5, null, bytes.buffer], [0, 'x', null, [...bytes]]]
    const copy = vi.spyOn(rows, 'slice')
    const db = mockD1({}, rows)
    const out = await runD1(db, buildD1Request(D1_KIND_QUERY, 'SELECT * FROM t'))
    expect(copy).not.toHaveBeenCalled()
    expect(db.stmt.raw).toHaveBeenCalledExactlyOnceWith({ columnNames: true })
    expect(db.stmt.run).not.toHaveBeenCalled()
    expect(out).toEqual(
      encodeD1RowsOk(columns, [
        [-2, 1.5, null, bytes],
        [0, 'x', null, bytes],
      ]),
    )
  })

  it('rejects malformed raw results instead of filling missing fields or coercing values', async () => {
    const cases: unknown[][][] = [
      [[], []],
      [[1], ['value']],
      [['a', 'b'], ['missing']],
      [['a'], [1, 2]],
      [['a'], [undefined]],
      [['a'], [{}]],
      [['a'], [[256]]],
      [['a'], [[1.5]]],
      [['a'], [2n ** 63n]],
      [['a'], [Number.NaN]],
    ]
    const req = buildD1Request(D1_KIND_RETURNING, 'INSERT INTO t DEFAULT VALUES RETURNING a')
    await Promise.all(
      cases.map(async (rows) => {
        const db = mockD1({}, rows)
        expect(await runD1(db, req)).toEqual(new Uint8Array([D1_ERR_INTERNAL]))
        expect(db.stmt.raw).toHaveBeenCalledOnce()
        expect(db.stmt.run).not.toHaveBeenCalled()
      }),
    )
  })

  it('distinguishes empty raw output from column names with no rows', async () => {
    const req = buildD1Request(D1_KIND_RETURNING, 'DELETE FROM t WHERE 0 RETURNING id')
    expect(await runD1(mockD1(), req)).toEqual(encodeD1RowsOk([], []))
    expect(await runD1(mockD1({}, [['id']]), req)).toEqual(encodeD1RowsOk(['id'], []))
  })

  it('rejects unsupported request kinds before preparing any SQL', async () => {
    const db = mockD1()
    const out = await runD1(db, buildD1Request(255, 'DELETE FROM t'))
    expect(out).toEqual(new Uint8Array([D1_ERR_USAGE]))
    expect(db.prepare).not.toHaveBeenCalled()
  })

  it.each([
    ['Replica disconnected from primary.', D1_ERR_CONNECTION],
    ['Cannot resolve D1 DB due to transient issue on remote node.', D1_ERR_CONNECTION],
    ['D1 DB reset because its code was updated.', D1_ERR_CONNECTION],
    ['D1 DB exceeded its CPU time limit and was reset.', D1_ERR_TIMEOUT],
    ['D1 DB is overloaded. Too many requests queued.', D1_ERR_BUSY],
    ['D1_TYPE_ERROR: unsupported type', D1_ERR_USAGE],
    ['Exceeded maximum DB size.', D1_ERR_INTERNAL],
    ['Unknown timeout', D1_ERR_INTERNAL],
    ['DB failed while processing "Network connection lost."', D1_ERR_INTERNAL],
  ] as const)(
    'preserves the failure category for direct and nested D1 replies %s',
    (message, code) => {
      const cause = new Error('D1_ERROR: ' + message)
      expect(classifyD1Error(message)).toBe(code)
      expect(classifyD1Error(cause)).toBe(code)
      expect(classifyD1Error(new Error('D1_ERROR', { cause }))).toBe(code)
    },
  )

  it('classifies SQLite/D1 errors consistently', () => {
    expect(classifyD1Error(new DOMException('expired', 'TimeoutError'))).toBe(D1_ERR_TIMEOUT)
    expect(classifyD1Error(new Error('UNIQUE constraint failed: todos.id'))).toBe(D1_ERR_UNIQUE)
    expect(classifyD1Error(new Error('FOREIGN KEY constraint failed'))).toBe(D1_ERR_FOREIGN_KEY)
    expect(classifyD1Error(new Error('CHECK constraint failed'))).toBe(D1_ERR_CONSTRAINT)
    expect(classifyD1Error(new Error('near "SELEC": syntax error'))).toBe(D1_ERR_SYNTAX)
    expect(classifyD1Error(new Error('SQLITE_BUSY: database is locked'))).toBe(D1_ERR_BUSY)
    expect(classifyD1Error(new Error('unknown failure'))).toBe(D1_ERR_INTERNAL)
  })
})

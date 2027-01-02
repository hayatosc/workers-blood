import { reset, runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseTodo, parseTodoList } from '../integration/todos.ts'
import worker from './worker.ts'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

afterEach(reset)

describe('typed batches on a D1 session', () => {
  it('reads back each insert in its own batch on local D1', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const titles = ['Tea', '珈琲']
    const todos = await Promise.all(
      titles.map(async (title) => {
        const response = await call('/todos/session-batch', {
          method: 'POST',
          body: JSON.stringify({ title }),
        })
        expect(response.status).toBe(201)
        expect(response.headers.get('x-d1-bookmark')).toBeTruthy()
        return parseTodo(await response.json())
      }),
    )
    expect(todos.map((todo) => todo.title)).toEqual(titles)
    expect(todos[0].id).not.toBe(todos[1].id)
  })

  it.each([
    { bookmark: 'after-insert', status: 201 },
    { bookmark: null, status: 201 },
    { bookmark: 'first-primary', status: 500 },
    { bookmark: '  ', status: 500 },
  ])(
    'runs a typed batch once and checks the returned bookmark $bookmark',
    async ({ bookmark, status }) => {
      const title = "don't split"
      const run = vi.fn<() => never>()
      const raw = vi.fn<() => never>()
      const write = { run }
      const read = { raw }
      const bind = vi.fn<(title: string) => typeof write>(() => write)
      const prepare = (sql: string) => (sql.startsWith('INSERT') ? { bind } : read)
      const batch = vi.fn<() => Promise<unknown>>().mockResolvedValue([
        { success: true, meta: { changes: 1 }, results: null },
        { success: true, results: [{ done: 0, title, id: 92 }] },
      ])
      const session = { prepare, batch, getBookmark: () => bookmark }
      const req = new Request('https://app/todos/session-batch', {
        method: 'POST',
        body: JSON.stringify({ title }),
      })
      const response = await worker.fetch(req, { DB: { withSession: () => session } })
      expect(batch).toHaveBeenCalledExactlyOnceWith([write, read])
      expect(bind).toHaveBeenCalledExactlyOnceWith(title)
      expect(run).not.toHaveBeenCalled()
      expect(raw).not.toHaveBeenCalled()
      expect(response.status).toBe(status)
      expect(response.headers.get('x-d1-bookmark')).toBe(status === 201 ? bookmark : null)
      const result: unknown = status === 201 ? await response.json() : await response.text()
      const failure: unknown = expect.stringContaining('Decode')
      expect(result).toEqual(status === 201 ? { id: 92, title, done: 0 } : failure)
    },
  )

  it('never retries a typed write or issues a bookmark for a malformed read result', async () => {
    const batch = vi.fn<() => Promise<unknown>>().mockResolvedValue([
      { success: true, meta: { changes: 1 }, results: [] },
      { success: true, results: [{ title: 'missing id and done' }] },
    ])
    const getBookmark = vi.fn<() => string>(() => 'incomplete')
    const session = { prepare: () => ({ bind: () => ({}) }), batch, getBookmark }
    const req = new Request('https://app/todos/session-batch', {
      method: 'POST',
      body: JSON.stringify({ title: 'one attempt' }),
    })
    const response = await worker.fetch(req, { DB: { withSession: () => session } })
    expect(response.status).toBe(500)
    expect(batch).toHaveBeenCalledOnce()
    expect(getBookmark).not.toHaveBeenCalled()
    expect(response.headers.has('x-d1-bookmark')).toBe(false)
  })
})

describe('typed inserts on D1 and Durable Object SQLite', () => {
  it.each([
    ['', 400],
    ['?session', 400],
    ['?list=large', 201],
  ] as const)('uses the binding-specific text limit for imports %s', async (query, expected) => {
    expect((await call('/init' + query, { method: 'POST' })).status).toBe(200)
    const label = '茶'.repeat(666_667)
    const result = await call('/todos/import' + query, {
      method: 'POST',
      body: JSON.stringify([{ id: 1, label, done: 0 }]),
    })
    expect(result.status).toBe(expected)
    expect(await result.text()).toBe(expected === 201 ? '1' : 'invalid insert')
  })

  it.each(['?returning', '?returning&session', '?returning&list=generated'])(
    'returns generated ids and defaults from every statement %s',
    async (query) => {
      expect((await call('/init' + query, { method: 'POST' })).status).toBe(200)
      const rows = Array.from({ length: 103 }, (_, i) => ({ title: '茶' + String(i) }))
      const response = await call('/todos/import' + query, {
        method: 'POST',
        body: JSON.stringify(rows),
      })
      expect(response.status).toBe(201)
      const data: unknown = await response.json()
      if (!Array.isArray(data)) throw new TypeError('Expected inserted rows')
      const returned = data.map(parseTodo).toSorted((a, b) => a.id - b.id)
      expect(returned).toHaveLength(rows.length)
      expect(returned.every(({ done }) => done === 0)).toBe(true)
      expect(returned.map(({ title }) => title).toSorted()).toEqual(
        rows.map(({ title }) => title).toSorted(),
      )
      expect(await (await call('/todos' + query)).json()).toEqual({ todos: returned })
    },
  )

  it('binds rows in order and submits a single batch only after validating every statement', async () => {
    const prepare = vi.fn<(query: string) => { bind(...params: unknown[]): unknown[] }>(() => ({
      bind: (...params) => params,
    }))
    const batch = vi
      .fn<(statements: unknown[][]) => Promise<unknown[]>>()
      .mockResolvedValue([33, 33, 33, 2].map((changes) => ({ success: true, meta: { changes } })))
    const rows = Array.from({ length: 101 }, (_, i) => ({
      id: i + 1,
      label: '茶' + String(i),
      done: 0,
    }))
    const submit = (records: typeof rows) =>
      worker.fetch(
        new Request('https://app/todos/import', { method: 'POST', body: JSON.stringify(records) }),
        { DB: { prepare, batch } },
      )
    expect(await (await submit([])).json()).toBe(0)
    expect((await submit([...rows, { ...rows[0], id: 2 ** 53 }])).status).toBe(400)
    expect(prepare).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
    expect(await (await submit(rows)).json()).toBe(101)
    expect(batch).toHaveBeenCalledOnce()
    const [statements] = batch.mock.calls[0]
    expect(statements.map((values) => values.length)).toEqual([99, 99, 99, 6])
    expect(statements.flat()).toEqual(rows.flatMap(({ id, label, done }) => [id, label, done]))
  })

  it.each(['', '?session', '?list=imports'])(
    'rolls back earlier statements on a late duplicate and retries the entire batch %s',
    async (query) => {
      expect((await call('/init' + query, { method: 'POST' })).status).toBe(200)
      const rows = Array.from({ length: 67 }, (_, i) => ({
        id: i + 1,
        label: "お茶 '? " + String(i),
        done: i % 2,
      }))
      const submit = (data: typeof rows) =>
        call('/todos/import' + query, { method: 'POST', body: JSON.stringify(data) })
      const failed = await submit([...rows.slice(0, -1), rows[0]])
      expect(failed.status).toBe(409)
      expect(await (await call('/todos' + query)).json()).toEqual({ todos: [] })
      const success = await submit(rows)
      expect(success.status).toBe(201)
      expect(await success.json()).toBe(rows.length)
      expect(await (await call('/todos' + query)).json()).toEqual({
        todos: rows.map(({ id, label, done }) => ({ id, title: label, done })),
      })
    },
  )
})

describe('D1 execution metadata', () => {
  it.each([
    ['Network connection lost.', 'Connection'],
    ['D1 DB storage operation exceeded timeout which caused object to be reset.', 'Timeout'],
    ['D1 DB is overloaded. Requests queued for too long.', 'Busy'],
  ])(
    'preserves the D1 %s failure through the statement, batch and script paths',
    async (message, expected) => {
      const error = new Error('D1_ERROR: ' + message)
      const run = vi.fn<() => Promise<unknown>>().mockRejectedValue(error)
      const batch = vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValue([{ success: false, error: message }])
      const exec = vi.fn<() => Promise<unknown>>().mockRejectedValue(error)
      const prepare = () => ({ bind: () => ({ run }) })
      const session = { prepare, batch, getBookmark: () => null }
      const DB = { prepare, exec, withSession: () => session }
      const submit = (path: string, data: unknown) =>
        worker.fetch(
          new Request('https://app' + path, { method: 'POST', body: JSON.stringify(data) }),
          { DB },
        )
      const results = [
        await submit('/todos/exec', { title: 'once' }),
        await submit('/todos/import?session', [{ id: 1, label: 'item', done: 0 }]),
        await submit('/init', {}),
      ]
      for (const response of results) expect(response.status).toBe(500)
      const messages = await Promise.all(results.map((response) => response.text()))
      for (const text of messages) expect(text).toContain('Error.' + expected)
      for (const op of [run, batch, exec]) expect(op).toHaveBeenCalledOnce()
    },
  )

  it.each(['', '?session', '?batch', '?batch&session'])(
    'returns statistics and typed rows from a single D1 execution %s',
    async (query) => {
      expect((await call('/init', { method: 'POST' })).status).toBe(200)
      const title = '茶'.repeat(1600)
      const response = await call('/todos/stats' + query, {
        method: 'POST',
        body: JSON.stringify({ title }),
      })
      expect(response.status).toBe(201)
      const row = { id: 1, title, done: 0 }
      const result: unknown = await response.json()
      const insert = { meta: { changes: 1, last_insert_id: 1 }, rows: [row] }
      const statements = query.includes('batch') ? [insert, { rows: [row] }] : [insert]
      expect(result).toMatchObject(statements)
      for (const index of statements.keys()) {
        expect(result).toHaveProperty([index, 'stats', 'duration_ms'], expect.any(Number))
        expect(result).toHaveProperty([index, 'stats', 'rows_read'], expect.any(Number))
        expect(result).toHaveProperty([index, 'stats', 'rows_written'], expect.any(Number))
      }
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM todos').first()).toEqual({ n: 1 })
    },
  )

  it('preserves replica and timing metadata through Wasm without a second call', async () => {
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      success: true,
      results: [{ title: 'sample', id: 2, done: 0 }],
      meta: {
        rows_read: 0,
        rows_written: 1,
        size_after: 8192,
        changed_db: true,
        total_attempts: 2,
        duration: 1.5,
        timings: { sql_duration_ms: 0.125 },
        served_by: 'server',
        served_by_region: 'APAC',
        served_by_primary: false,
      },
    })
    const req = new Request('https://app/todos/stats', {
      method: 'POST',
      body: JSON.stringify({ title: 'sample' }),
    })
    const response = await worker.fetch(req, { DB: { prepare: () => ({ bind: () => ({ run }) }) } })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject([
      {
        stats: {
          rows_read: 0,
          rows_written: 1,
          size_after: 8192,
          changed_db: true,
          total_attempts: 2,
          duration_ms: 1.5,
          sql_duration_ms: 0.125,
          served_by: 'server',
          served_by_region: 'APAC',
          served_by_primary: false,
        },
        rows: [{ id: 2, title: 'sample', done: 0 }],
      },
    ])
    expect(run).toHaveBeenCalledOnce()
  })

  it('returns affected rows and the last insert id from the same D1 run', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const insert = async (title: string): Promise<unknown> => {
      const response = await call('/todos/exec', {
        method: 'POST',
        body: JSON.stringify({ title }),
      })
      expect(response.status).toBe(201)
      return response.json()
    }
    await insert('first')
    const result = await insert("second's title")
    const row = await env.DB.prepare('SELECT id, COUNT(*) AS n FROM todos WHERE title = ?')
      .bind("second's title")
      .first()
    expect(row?.n).toBe(1)
    expect(row?.id).toBeGreaterThan(1)
    expect(result).toEqual({ changes: 1, last_insert_id: row?.id })
  })

  it('does not report a failed write as created or replay it through Wasm', async () => {
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      success: false,
      error: 'UNIQUE constraint failed: todos.id',
      meta: { changes: 1, last_row_id: 42 },
    })
    const req = new Request('https://app/todos/exec', {
      method: 'POST',
      body: JSON.stringify({ title: 'one attempt' }),
    })
    const db = { prepare: () => ({ bind: () => ({ run }) }) }
    const response = await worker.fetch(req, { DB: db })
    expect(response.status).toBe(409)
    expect(run).toHaveBeenCalledOnce()
  })
})

describe('d1-todos on SQLite-backed Durable Objects', () => {
  it.each(['', '&batch'])(
    'returns SQLite cursor statistics and typed rows from the same transaction %s',
    async (batch) => {
      const query = '?list=measured'
      expect((await call('/init' + query, { method: 'POST' })).status).toBe(200)
      const title = '茶'.repeat(2000)
      const response = await call('/todos/stats' + query + batch, {
        method: 'POST',
        body: JSON.stringify({ title }),
      })
      expect(response.status).toBe(201)
      const row = { id: 1, title, done: 0 }
      const result: unknown = await response.json()
      const stub = exports.TodoObject.getByName('measured')
      const counters = await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql
        const cursor = sql.exec('SELECT done, id, title FROM todos WHERE title = ?', title)
        try {
          const rows = [...cursor.raw()]
          return { rows, read: cursor.rowsRead, size: sql.databaseSize }
        } finally {
          cursor.close()
        }
      })
      expect(counters.rows).toEqual([[0, 1, title]])
      const insert = {
        meta: { changes: 1, last_insert_id: null },
        rows: [row],
        stats: { size_after: counters.size, duration_ms: null },
      }
      const select = {
        meta: { changes: 0 },
        rows: [row],
        stats: { rows_read: counters.read, rows_written: 0, size_after: counters.size },
      }
      expect(result).toMatchObject(batch ? [insert, select] : [insert])
      expect(result).toHaveProperty([0, 'stats', 'rows_written'], expect.any(Number))
    },
  )

  it('uses one database per list and keeps shared D1 separate', async () => {
    const named = '?list=%E8%8C%B6%2B1'
    const other = '?list=%E8%8C%B6+1'
    const init = await Promise.all(
      [named, other, ''].map((query) => call('/init' + query, { method: 'POST' })),
    )
    expect(await Promise.all(init.map((res) => res.text()))).toEqual([
      'initialized',
      'initialized',
      'initialized',
    ])
    expect(await (await call('/todos')).json()).toEqual({ todos: [] })
    const title = '\uFEFF' + '茶'.repeat(2048)
    const created = await call('/todos' + named, {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({ id: 1, title, done: 0 })
    expect((await call('/todos/1/done' + named, { method: 'POST' })).status).toBe(200)
    expect((await call('/todos/2/done' + named, { method: 'POST' })).status).toBe(404)
    expect(await (await call('/todos' + named)).json()).toEqual({
      todos: [{ id: 1, title, done: 1 }],
    })
    expect(await (await call('/todos' + other)).json()).toEqual({ todos: [] })
    expect(await (await call('/todos')).json()).toEqual({ todos: [] })
    expect((await call('/todos/1' + named, { method: 'DELETE' })).status).toBe(204)
    expect((await call('/todos/1' + named, { method: 'DELETE' })).status).toBe(404)
  })

  it('keeps concurrent inserts distinct and returns missing or repeated delete slots in order', async () => {
    expect((await call('/init?list=parallel', { method: 'POST' })).status).toBe(200)
    const titles = Array.from({ length: 8 }, (_, i) => '並列-' + String(i))
    const rows = await Promise.all(
      titles.map(async (title) => {
        const res = await call('/todos?list=parallel', {
          method: 'POST',
          body: JSON.stringify({ title }),
        })
        expect(res.status).toBe(201)
        return parseTodo(await res.json())
      }),
    )
    expect(rows.map((row) => row.title)).toEqual(titles)
    expect(new Set(rows.map((row) => row.id)).size).toBe(titles.length)
    const remove = await call(
      `/todos/batch?list=parallel&id=${rows[5].id}&id=42&id=${rows[2].id}&id=${rows[5].id}`,
      { method: 'DELETE' },
    )
    expect(remove.status).toBe(200)
    expect(await remove.json()).toEqual([rows[5], null, rows[2], null])
    const list = parseTodoList(await (await call('/todos?list=parallel')).json())
    expect(list.todos).toHaveLength(6)
    expect(list.todos).not.toContainEqual(rows[5])
    expect(list.todos).not.toContainEqual(rows[2])
  })

  it('rolls back the first deletion when a later trigger aborts the batch', async () => {
    expect((await call('/init?list=guard', { method: 'POST' })).status).toBe(200)
    const stub = exports.TodoObject.getByName('guard')
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql
        .exec(
          `
        INSERT INTO todos(title) VALUES ('first'), ('second');
        CREATE TRIGGER keep_second BEFORE DELETE ON todos WHEN OLD.id = 2
        BEGIN SELECT RAISE(ABORT, 'keep second'); END;
      `,
        )
        .close()
    })
    const res = await call('/todos/batch?list=guard&id=1&id=2', { method: 'DELETE' })
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('batch delete failed')
    expect(await (await call('/todos?list=guard')).json()).toEqual({
      todos: [
        { id: 1, title: 'first', done: 0 },
        { id: 2, title: 'second', done: 0 },
      ],
    })
    expect((await call('/todos/1?list=guard', { method: 'DELETE' })).status).toBe(204)
  })

  it.each(['list=', 'list=%20', 'list=%zz', 'list=a&list=b', 'list=a&l%69st=a'])(
    'rejects ambiguous or malformed list names %s',
    async (query) => {
      expect((await call('/init?' + query, { method: 'POST' })).status).toBe(400)
    },
  )
})

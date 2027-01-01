import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseTodo, parseTodoList } from './todos.ts'
import worker from '../../examples/d1-todos/worker.ts'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

afterEach(reset)

describe('d1-todos Worker on local D1', () => {
  it('runs Blood sql.Db CRUD queries end-to-end on D1', async () => {
    expect((await call('/health')).status).toBe(200)
    expect((await call('/init', { method: 'POST' })).status).toBe(200)

    const bad = await call('/todos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '' }),
    })
    expect(bad.status).toBe(400)

    const created = await call('/todos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'ship workers-blood' }),
    })
    expect(created.status).toBe(201)
    const todo = parseTodo(await created.json())
    expect(todo.title).toBe('ship workers-blood')
    expect(todo.done).toBe(0)

    const row = await env.DB.prepare('SELECT id, title, done FROM todos WHERE id = ?')
      .bind(todo.id)
      .first()
    expect(row).toEqual({ id: todo.id, title: 'ship workers-blood', done: 0 })

    const list = await call('/todos')
    expect(list.status).toBe(200)
    expect(parseTodoList(await list.json()).todos).toEqual([todo])

    expect((await call(`/todos/${todo.id}/done`, { method: 'POST' })).status).toBe(200)
    expect((await call('/todos/999/done', { method: 'POST' })).status).toBe(404)
    expect((await call(`/todos/${todo.id}`, { method: 'DELETE' })).status).toBe(204)

    const after = parseTodoList(await (await call('/todos')).json())
    expect(after.todos).toEqual([])
  })

  it('preserves a leading U+FEFF through Blood bind, D1 storage and query decoding', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const title = '\uFEFFA'
    const created = await call('/todos', { method: 'POST', body: JSON.stringify({ title }) })
    expect(created.status).toBe(201)
    const todo = parseTodo(await created.json())
    const row = await env.DB.prepare('SELECT title, hex(title) AS bytes FROM todos WHERE id = ?')
      .bind(todo.id)
      .first()
    expect(row).toEqual({ title, bytes: 'EFBBBF41' })
    expect(todo.title).toBe(title)
    expect(parseTodoList(await (await call('/todos')).json()).todos).toContainEqual(todo)
  })

  it('reads a bound session write and resumes from the D1 bookmark on another request', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const initial = await call('/todos/session')
    expect(initial.status).toBe(200)
    expect(initial.headers.get('x-d1-bookmark')).toBeTruthy()
    const title = '\uFEFF' + "session's 予定 ♥".repeat(512)
    const created = await call('/todos/session', {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    expect(created.status).toBe(201)
    const todo = parseTodo(await created.json())
    expect(todo.title).toBe(title)
    expect(
      await env.DB.prepare('SELECT title FROM todos WHERE id = ?').bind(todo.id).first(),
    ).toEqual({ title })
    const bookmark = created.headers.get('x-d1-bookmark')
    if (!bookmark) throw new Error('Missing D1 bookmark')
    const resumed = await call('/todos/session', { headers: { 'x-d1-bookmark': bookmark } })
    expect(resumed.status).toBe(200)
    expect(resumed.headers.get('x-d1-bookmark')).toBeTruthy()
    const todos = parseTodoList(await resumed.json()).todos.map(parseTodo)
    expect(todos).toEqual([todo])
  })

  it('keeps each concurrent session read paired with its own insert', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const titles = Array.from({ length: 8 }, (_, i) => `予定 ${i}`)
    const todos = await Promise.all(
      titles.map(async (title) => {
        const response = await call('/todos/session', {
          method: 'POST',
          body: JSON.stringify({ title }),
        })
        expect(response.status).toBe(201)
        expect(response.headers.get('x-d1-bookmark')).toBeTruthy()
        return parseTodo(await response.json())
      }),
    )
    expect(todos.map((todo) => todo.title)).toEqual(titles)
    expect(new Set(todos.map((todo) => todo.id)).size).toBe(titles.length)
  })

  it('submits a typed write and read together through the session', async () => {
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
    const session = { prepare, batch, getBookmark: () => 'after-insert' }
    const req = new Request('https://app/todos/session', {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    const response = await worker.fetch(req, { DB: { withSession: () => session } })
    expect(batch).toHaveBeenCalledExactlyOnceWith([write, read])
    expect(bind).toHaveBeenCalledExactlyOnceWith(title)
    expect(run).not.toHaveBeenCalled()
    expect(raw).not.toHaveBeenCalled()
    expect(response.status).toBe(201)
    expect(response.headers.get('x-d1-bookmark')).toBe('after-insert')
    expect(await response.json()).toEqual({ id: 92, title, done: 0 })
  })

  it('never retries a typed write or issues a bookmark for a malformed read result', async () => {
    const batch = vi.fn<() => Promise<unknown>>().mockResolvedValue([
      { success: true, meta: { changes: 1 }, results: [] },
      { success: true, results: [{ title: 'missing id and done' }] },
    ])
    const getBookmark = vi.fn<() => string>(() => 'incomplete')
    const session = { prepare: () => ({ bind: () => ({}) }), batch, getBookmark }
    const req = new Request('https://app/todos/session', {
      method: 'POST',
      body: JSON.stringify({ title: 'one attempt' }),
    })
    const response = await worker.fetch(req, { DB: { withSession: () => session } })
    expect(response.status).toBe(500)
    expect(batch).toHaveBeenCalledOnce()
    expect(getBookmark).not.toHaveBeenCalled()
    expect(response.headers.has('x-d1-bookmark')).toBe(false)
  })

  it('validates all IDs and titles before submitting a batch', async () => {
    const prepare = vi.fn<() => never>()
    const batch = vi.fn<() => never>()
    const submit = (body: string) =>
      worker.fetch(new Request('https://app/todos/batch', { method: 'POST', body }), {
        DB: { prepare, batch },
      })
    const bad = await submit('[{"id":1,"title":"first"},{"id":9007199254740992,"title":"unsafe"}]')
    expect(bad.status).toBe(400)
    expect(await bad.text()).toContain('id')
    const blank = await submit(JSON.stringify([{ id: 2, title: '  \t ' }]))
    expect(blank.status).toBe(400)
    expect(prepare).not.toHaveBeenCalled()
    expect(batch).not.toHaveBeenCalled()
    expect((await call('/todos/9007199254740992/done', { method: 'POST' })).status).toBe(400)
  })

  it('accepts an empty batch as a no-op', async () => {
    const response = await call('/todos/batch', { method: 'POST', body: '[]' })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual([])
  })

  it('imports bound titles atomically and returns ordered metadata across the 4096-byte host buffer', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const todos = Array.from({ length: 230 }, (_, index) => ({
      id: 5000 - index,
      title: `todo '${index}'; ♥`,
    }))
    const response = await call('/todos/batch', { method: 'POST', body: JSON.stringify(todos) })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual(
      todos.map(({ id }) => ({ changes: 1, last_insert_id: id })),
    )
    const rows = parseTodoList(await (await call('/todos')).json()).todos.map(parseTodo)
    expect(rows).toEqual(todos.toReversed().map(({ id, title }) => ({ id, title, done: 0 })))
  })

  it('rolls back earlier writes when a later prepared insert violates a unique constraint', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const todos = [
      { id: 7001, title: 'first' },
      { id: 7001, title: 'duplicate' },
    ]
    const response = await call('/todos/batch', { method: 'POST', body: JSON.stringify(todos) })
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('duplicate todo id')
    expect(await env.DB.prepare('SELECT id FROM todos WHERE id = 7001').first()).toBeNull()
  })

  it('returns each deleted row in request order and leaves a null for misses', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const first = { id: 81, title: '予定'.repeat(1024) }
    const second = { id: 82, title: 'second' }
    const imported = await call('/todos/batch', {
      method: 'POST',
      body: JSON.stringify([first, second]),
    })
    expect(imported.status).toBe(201)
    const invalid = await call('/todos/batch?id=81&id=0', { method: 'DELETE' })
    expect(invalid.status).toBe(400)
    const response = await call('/todos/batch?id=82&id=83&id=%38%31&id=82', { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([
      { ...second, done: 0 },
      null,
      { ...first, done: 0 },
      null,
    ])
    expect(await env.DB.prepare('SELECT id FROM todos WHERE id IN (81,82)').first()).toBeNull()
  })

  it('rolls back earlier DELETE RETURNING statements when a later delete fails', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    await env.DB.prepare("INSERT INTO todos(id,title) VALUES(91,'a'),(92,'b')").run()
    await env.DB.prepare(
      "CREATE TRIGGER keep_todo BEFORE DELETE ON todos WHEN old.id = 92 BEGIN SELECT RAISE(ABORT, 'keep todo'); END",
    ).run()
    const response = await call('/todos/batch?id=91&id=92', { method: 'DELETE' })
    expect(response.status).toBe(500)
    const rows = await env.DB.prepare('SELECT id FROM todos WHERE id IN (91,92) ORDER BY id').all()
    expect(rows.results).toEqual([{ id: 91 }, { id: 92 }])
  })

  it('does not re-execute INSERT RETURNING when the WKD1 result exceeds 4096 bytes', async () => {
    expect((await call('/init', { method: 'POST' })).status).toBe(200)
    const title = 'large'.repeat(1024)
    const created = await call('/todos', { method: 'POST', body: JSON.stringify({ title }) })
    expect(created.status).toBe(201)
    expect(parseTodo(await created.json()).title).toBe(title)
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM todos WHERE title = ?')
      .bind(title)
      .first()
    expect(count).toEqual({ n: 1 })
  })
})

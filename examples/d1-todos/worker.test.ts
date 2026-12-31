import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

interface Todo {
  id: number
  title: string
  done: number
}

function parseTodo(raw: unknown): Todo {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'id' in raw &&
    typeof raw.id === 'number' &&
    'title' in raw &&
    typeof raw.title === 'string' &&
    'done' in raw &&
    typeof raw.done === 'number'
  ) {
    return { id: raw.id, title: raw.title, done: raw.done }
  }
  throw new Error(`unexpected todo payload: ${JSON.stringify(raw)}`)
}

function parseTodoList(raw: unknown): { todos: unknown[] } {
  if (typeof raw === 'object' && raw !== null && 'todos' in raw && Array.isArray(raw.todos)) {
    return { todos: raw.todos }
  }
  throw new Error(`unexpected todo list payload: ${JSON.stringify(raw)}`)
}

describe('d1-todos Worker on real Cloudflare D1 (Vitest workerd)', () => {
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

    // Verify directly against real D1 binding in workerd.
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
})

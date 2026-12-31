import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path, init) => exports.default.fetch(`http://example.com${path}`, init)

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
    const todo = await created.json()
    expect(todo.title).toBe('ship workers-blood')
    expect(todo.done).toBe(0)

    // Verify directly against real D1 binding in workerd.
    const row = await env.DB.prepare('SELECT id, title, done FROM todos WHERE id = ?').bind(todo.id).first()
    expect(row).toEqual({ id: todo.id, title: 'ship workers-blood', done: 0 })

    const list = await call('/todos')
    expect(list.status).toBe(200)
    expect((await list.json()).todos).toEqual([todo])

    expect((await call(`/todos/${todo.id}/done`, { method: 'POST' })).status).toBe(200)
    expect((await call('/todos/999/done', { method: 'POST' })).status).toBe(404)
    expect((await call(`/todos/${todo.id}`, { method: 'DELETE' })).status).toBe(204)

    const after = await (await call('/todos')).json()
    expect(after.todos).toEqual([])
  })
})

import { reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('adds a todo to the list', async () => {
  await exports.default.fetch('https://example.com/init', { method: 'POST' })
  const url = 'https://example.com/todos'
  const created = await exports.default.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Buy tea' }),
  })
  expect(created.status).toBe(201)

  const list = await exports.default.fetch(url)
  expect(await list.json()).toEqual({ todos: [{ id: 1, title: 'Buy tea', done: 0 }] })
})

import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

it('reads directly seeded KV bindings inside @derive(http.Api)', async () => {
  await env.KV.put('note', 'from-vitest-kv')
  const hit = await call('/kv/note')
  expect(hit.status).toBe(200)
  expect(await hit.text()).toBe('from-vitest-kv')

  expect((await call('/kv/missing')).status).toBe(404)
  expect((await call('/hello/Ada', { method: 'POST' })).status).toBe(405)
})

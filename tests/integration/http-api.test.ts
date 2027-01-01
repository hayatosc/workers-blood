import { reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

it('routes the greeting only for its declared method and path', async () => {
  expect((await call('/unknown')).status).toBe(404)
  expect((await call('/hello/Ada', { method: 'POST' })).status).toBe(405)
})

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

it('keeps the encoded GET size and content type when serving HEAD', async () => {
  const url = '/hello/' + encodeURIComponent('緑茶')
  const [get, head] = await Promise.all([call(url), call(url, { method: 'HEAD' })])
  expect(get.status).toBe(200)
  expect(head.status).toBe(get.status)
  expect(head.body).toBeNull()
  expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'))
  expect(head.headers.get('content-length')).toBe(String((await get.bytes()).byteLength))
})

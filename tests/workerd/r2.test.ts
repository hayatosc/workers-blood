import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('identifies an aborted upload by its original ID without publishing an object', async () => {
  const response = await exports.default.fetch('https://example.com/r2/cancelled.txt', {
    method: 'POST',
    body: 'uncommitted',
  })
  expect(response.status).toBe(204)
  expect(await env.BUCKET.head('cancelled.txt')).toBeNull()
})

it.each([
  ['', 'abcdef'],
  ['bytes=1-3', 'bcd'],
])('marks an R2 body used only after collection for range "%s"', async (range, expected) => {
  await env.BUCKET.put('note.txt', 'abcdef')
  const response = await exports.default.fetch('https://example.com/r2/note.txt', {
    headers: range ? { range } : {},
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('x-body-used')).toBe('false,true')
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode(expected))
})

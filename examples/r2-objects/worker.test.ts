import { reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('uploads and downloads a file', async () => {
  const uploaded = await exports.default.fetch('https://example.com/objects/note.txt', {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: 'Buy tea',
  })
  expect(uploaded.status).toBe(200)

  const download = await exports.default.fetch('https://example.com/download/note.txt')
  expect(await download.text()).toBe('Buy tea')
})

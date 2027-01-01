import { reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('stores and reads a greeting in KV', async () => {
  const welcome = await exports.default.fetch('https://example.com/')
  expect(await welcome.json()).toMatchObject({ message: 'Hello from Blood on Cloudflare Workers!' })

  const url = 'https://example.com/kv/greeting'
  const saved = await exports.default.fetch(url, { method: 'PUT', body: 'Hello, Ada!' })
  expect(saved.status).toBe(201)
  const stored = await exports.default.fetch(url)
  expect(new TextDecoder().decode(await stored.arrayBuffer())).toBe('Hello, Ada!')
})

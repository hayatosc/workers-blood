import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('delivers an enqueued job to KV', async () => {
  const response = await exports.default.fetch('https://example.com/enqueue', {
    method: 'POST',
    body: 'Prepare the report',
  })
  expect(response.status).toBe(202)
  await expect
    .poll(
      async () => {
        const { keys } = await env.KV.list({ prefix: 'q:' })
        return Promise.all(keys.map(({ name }) => env.KV.get(name)))
      },
      { timeout: 4000 },
    )
    .toEqual(['Prepare the report'])
})

import { reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

it('greets the name from the route with the configured prefix', async () => {
  const response = await exports.default.fetch('https://example.com/hello/Ada')
  expect(await response.json()).toEqual({
    message: 'Hello from @derive(http.Api), Ada!',
    name: 'Ada',
  })
})

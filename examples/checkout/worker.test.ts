import { introspectWorkflowInstance, reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

const order = (item: string) =>
  exports.default.fetch('https://example.com/orders', {
    method: 'POST',
    body: JSON.stringify({ item, count: 2 }),
  })

it('prices an order and carries it through the Workflow', async () => {
  const response = await order('tea')
  expect(response.status).toBe(202)
  expect(await response.json()).toBe(900)
  const location = response.headers.get('location')
  expect(location).toMatch(/^\//)
  const placed = `https://example.com${location}`
  const done = async (): Promise<unknown> => (await exports.default.fetch(placed)).json()
  await expect.poll(done, { timeout: 5000 }).toBe('paid 900 for 2-tea')
})

it('retries a step that fails', async () => {
  await using run = await introspectWorkflowInstance(env.ORDERS, 'flaky')
  await run.modify(async (change) => {
    await change.disableRetryDelays()
    await change.mockStepError({ name: 'charge' }, new Error('bank is closed'), 1)
  })
  await env.ORDERS.create({ id: 'flaky', params: { item: 'teapot', count: 1 } })
  await run.waitForStatus('complete')
  expect(await run.getOutput()).toBe('paid 3200 for 1-teapot')
})

it('refuses what is not for sale', async () => {
  expect((await order('coffee')).status).toBe(400)
})

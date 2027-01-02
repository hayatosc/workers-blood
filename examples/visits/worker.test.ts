import { createExecutionContext, createScheduledController, reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import worker from './dist/worker.mjs'

afterEach(reset)

const visit = async () => (await exports.default.fetch('https://example.com/')).text()

it('counts visits and files the day at midnight, as often as it is asked to', async () => {
  const today = new Date().toISOString().slice(0, 10)
  expect(await visit()).toBe('Visit 1 today')
  expect(await visit()).toBe('Visit 2 today')
  const scheduledTime = Date.parse(today) + 86_400_000
  const midnight = createScheduledController({ cron: '0 0 * * *', scheduledTime })
  await worker.scheduled(midnight, env, createExecutionContext())
  await worker.scheduled(midnight, env, createExecutionContext())
  expect(await env.DAYS.get(`visits:${today}`)).toBe('2')
})

import { createExecutionContext, createScheduledController, reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import worker from './dist/worker.mjs'

afterEach(reset)

const visit = async () => (await exports.default.fetch('https://example.com/')).text()

it('counts visits and files the day at midnight', async () => {
  expect(await visit()).toBe('Visit 1 today')
  expect(await visit()).toBe('Visit 2 today')
  const scheduledTime = Date.parse('2026-03-02T00:00:00Z')
  const midnight = createScheduledController({ cron: '0 0 * * *', scheduledTime })
  await worker.scheduled(midnight, env, createExecutionContext())
  expect(await env.DAYS.get('visits:2026-03-01')).toBe('2')
  expect(await visit()).toBe('Visit 1 today')
})

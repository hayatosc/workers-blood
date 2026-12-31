import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

describe('http-api (@derive(http.Api)) Worker on workerd (Vitest)', () => {
  it('routes path parameters and reads env vars via workers.http', async () => {
    const greet = await call('/hello/cloudflare')
    expect(greet.status).toBe(200)
    expect(await greet.json()).toEqual({
      message: 'Hello from @derive(http.Api), cloudflare!',
      name: 'cloudflare',
    })

    const health = await call('/health')
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')
  })

  it('reads directly seeded KV bindings inside @derive(http.Api)', async () => {
    await env.KV.put('note', 'from-vitest-kv')
    const hit = await call('/kv/note')
    expect(hit.status).toBe(200)
    expect(await hit.text()).toBe('from-vitest-kv')

    expect((await call('/kv/missing')).status).toBe(404)
    expect((await call('/health', { method: 'POST' })).status).toBe(405)
  })
})

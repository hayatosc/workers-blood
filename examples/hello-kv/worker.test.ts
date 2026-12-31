import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

describe('hello-kv Worker on workerd (Vitest)', () => {
  it('serves greeting from env vars and health check', async () => {
    const root = await call('/')
    expect(root.status).toBe(200)
    expect(await root.json()).toEqual({
      message: 'Hello from Blood on Cloudflare Workers!',
      runtime: 'blood-wasm32',
    })

    const health = await call('/health')
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')
  })

  it('handles KV CRUD, prefix listing, and KvTtl refinement checks', async () => {
    expect((await call('/kv/foo')).status).toBe(404)
    expect((await call('/kv/foo?ttl=10', { method: 'PUT', body: 'bad' })).status).toBe(400)

    const put = await call('/kv/foo?ttl=60', { method: 'PUT', body: 'bar' })
    expect(put.status).toBe(201)
    expect(await put.json()).toEqual({ key: 'foo', status: 'stored' })
    expect(await env.KV.get('foo')).toBe('bar')

    const get = await call('/kv/foo')
    expect(get.status).toBe(200)
    expect(await get.text()).toBe('bar')

    await call('/kv/user:1', { method: 'PUT', body: 'alice' })
    const list = await call('/kv?prefix=user:')
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ keys: ['user:1'] })

    const del = await call('/kv/user:1', { method: 'DELETE' })
    expect(del.status).toBe(204)
    expect((await call('/kv/user:1')).status).toBe(404)
  })

  it('returns 405 for unsupported methods and 404 for unknown routes', async () => {
    expect((await call('/health', { method: 'POST' })).status).toBe(405)
    expect((await call('/missing')).status).toBe(404)
  })
})

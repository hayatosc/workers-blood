import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import worker from './worker.ts'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

function unavailable() {
  throw new Error('network failure')
}

describe('Workers AI with a local binding on workerd', () => {
  const prompt = 'こんにちは "Blood"'
  const request = (path = '/ai') =>
    new Request(`https://example.com${path}`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })

  it('round-trips a typed result larger than the host buffer without repeating inference', async () => {
    const response = '答え'.repeat(1500)
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({ response })
    const result = await worker.fetch(request(), { TEST_AI: { run } })
    expect(result.status).toBe(200)
    expect(await result.text()).toBe(response)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      { prompt },
      { gateway: { id: 'test', skipCache: false, cacheTtl: 60 } },
    )
  })

  it('forwards SSE and binary responses via invocation streams', async () => {
    const sse = 'data: one\n\ndata: [DONE]\n\n'
    const bytes = Uint8Array.of(255, 0, 128)
    const run = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(new Response(sse).body)
      .mockResolvedValueOnce(bytes)
    const bindings = { TEST_AI: { run } }
    const text = await worker.fetch(request('/ai/stream'), bindings)
    expect(text.headers.get('content-type')).toBe('text/event-stream')
    expect(await text.text()).toBe(sse)
    expect(run).toHaveBeenCalledWith('test/text', { prompt, stream: true })
    const binary = await worker.fetch(request('/ai/binary'), bindings)
    expect(binary.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await binary.arrayBuffer())).toEqual(bytes)
    expect(run).toHaveBeenCalledWith('test/image', { prompt })
  })

  it('distinguishes missing bindings, failed inference, and malformed typed output', async () => {
    const missing = await worker.fetch(request(), {})
    expect(missing.status).toBe(500)
    expect(await missing.text()).toContain('MissingBinding')
    const failed = await worker.fetch(request(), { TEST_AI: { run: unavailable } })
    expect(failed.status).toBe(500)
    expect(await failed.text()).toContain('Failed')
    const invalid = await worker.fetch(request(), { TEST_AI: { run: () => ({ response: 42 }) } })
    expect(invalid.status).toBe(500)
    expect(await invalid.text()).toContain('BadWire')
  })
})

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
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(new TextEncoder().encode('bar'))

    await call('/kv/user:1', { method: 'PUT', body: 'alice' })
    const list = await call('/kv?prefix=user:')
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ keys: ['user:1'] })

    const del = await call('/kv/user:1', { method: 'DELETE' })
    expect(del.status).toBe(204)
    expect((await call('/kv/user:1')).status).toBe(404)
  })

  it('uses cache and expiration options and continues a paged list with its opaque cursor', async () => {
    const expiration = Math.floor(Date.now() / 1000) + 3600
    const put = await call(`/namespace/page:a?expiration=${expiration}`, {
      method: 'PUT',
      body: 'alpha',
    })
    expect(put.status).toBe(204)
    expect((await call('/namespace/page:b', { method: 'PUT', body: 'beta' })).status).toBe(204)
    const get = await call('/namespace/page:a?cache_ttl=120')
    expect(await get.text()).toBe('alpha')
    expect((await call('/namespace?limit=1001')).status).toBe(400)
    const first = await call('/namespace?prefix=page:&limit=1')
    const page: unknown = await first.json()
    if (
      !page ||
      typeof page !== 'object' ||
      !('cursor' in page) ||
      typeof page.cursor !== 'string'
    ) {
      throw new Error('Missing KV cursor')
    }
    expect(page).toEqual({
      keys: [{ name: 'page:a', expiration }],
      list_complete: false,
      cursor: page.cursor,
    })
    expect(page.cursor.length).toBeGreaterThan(0)
    const next = await call(`/namespace?prefix=page:&cursor=${encodeURIComponent(page.cursor)}`)
    expect(await next.json()).toEqual({
      keys: [{ name: 'page:b', expiration: 0 }],
      list_complete: true,
      cursor: '',
    })
  })

  it('matches native KV text decoding on malformed UTF-8 while strict reads still fail', async () => {
    const bytes = Uint8Array.of(65, 255, 66, 0xe2, 0x82)
    await env.KV.put('malformed', bytes)
    const native = await env.KV.get('malformed', { type: 'text', cacheTtl: 120 })
    expect(native).toBe('A\uFFFDB\uFFFD')
    const text = await call('/namespace/malformed?type=text&cache_ttl=120')
    expect(text.status).toBe(200)
    expect(await text.text()).toBe(native)
    const strict = await call('/namespace/malformed')
    expect(strict.status).toBe(400)
    expect(await strict.text()).toBe('not a text value')
    expect(new Uint8Array(await (await call('/kv/malformed')).arrayBuffer())).toEqual(bytes)
    await env.KV.put('empty-text', '')
    const empty = await call('/namespace/empty-text?type=text')
    expect(empty.status).toBe(200)
    expect(await empty.text()).toBe('')
    expect((await call('/namespace/not-present?type=text')).status).toBe(404)
  })

  it('writes typed metadata with expiration and reads single and bulk text entries', async () => {
    const label = 'cafe & "tea"'
    const put = await call(`/namespace/tagged?label=${encodeURIComponent(label)}&ttl=120`, {
      method: 'PUT',
      body: 'menu',
    })
    expect(put.status).toBe(204)
    const tagged = { value: 'menu', metadata: { label } }
    const missing = { value: null, metadata: null }
    const empty = { value: '', metadata: null }
    await env.KV.put('plain', '')
    expect(await (await call('/namespace/tagged?type=metadata&cache_ttl=60')).json()).toEqual(
      tagged,
    )
    expect(await (await call('/namespace/absent?type=metadata')).json()).toEqual(missing)
    expect(await (await call('/namespace/plain?type=metadata')).json()).toEqual(empty)
    const bulk = await call('/namespace?keys=plain,tagged,absent,tagged&cache_ttl=60')
    expect(bulk.status).toBe(200)
    expect(await bulk.json()).toEqual([empty, tagged, missing, tagged])
    const list = await call('/namespace?prefix=tagged')
    expect(await list.text()).toMatch(/"expiration":[1-9]\d+/)
  })

  it('rejects oversized metadata, invalid keys and overlong batches before KV operations', async () => {
    const put = await call(`/namespace/large?label=${'é'.repeat(507)}`, { method: 'PUT' })
    expect(put.status).toBe(400)
    expect(await env.KV.get('large')).toBeNull()
    expect((await call('/namespace?keys=valid,..')).status).toBe(400)
    expect((await call('/namespace?keys=valid&cache_ttl=29')).status).toBe(400)
    expect((await call('/namespace/valid?type=metadata&cache_ttl=29')).status).toBe(400)
    expect((await call(`/namespace?keys=${Array(101).fill('key').join(',')}`)).status).toBe(400)
  })

  it('copies a binary KV stream through Wasm and distinguishes misses from empty values', async () => {
    const bytes = new Uint8Array(9000).fill(255)
    bytes[8192] = 0
    await env.KV.put('source', bytes)
    const copy = await call('/namespace/copy?from=source&ttl=120&cache_ttl=60', { method: 'PUT' })
    expect(copy.status).toBe(204)
    const result = await call('/kv/copy')
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes)
    await env.KV.put('empty', '')
    expect((await call('/namespace/empty')).status).toBe(200)
    expect((await call('/namespace/copy?from=missing', { method: 'PUT' })).status).toBe(404)
  })

  it('maps missing bindings and host failures to errors rather than KV misses', async () => {
    const request = new Request('https://example.com/namespace/key')
    const missing = await worker.fetch(request.clone(), {})
    expect(missing.status).toBe(500)
    expect(await missing.text()).toBe('KV binding not found')
    const failed = await worker.fetch(request, {
      KV: { get: unavailable, put: unavailable, delete: unavailable, list: unavailable },
    })
    expect(failed.status).toBe(500)
    expect(await failed.text()).toBe('KV operation failed')
  })

  it('returns 405 for unsupported methods and 404 for unknown routes', async () => {
    expect((await call('/health', { method: 'POST' })).status).toBe(405)
    expect((await call('/missing')).status).toBe(404)
  })
})

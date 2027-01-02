import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../../examples/hello-kv/worker.ts'
import { createWorker } from '../../js/worker.ts'
import fixture from '../workerd/app.wasm'

afterEach(reset)

const namespaceWorker = createWorker(fixture)

const call = (path: string, init?: RequestInit) => {
  const url = `http://example.com${path}`
  return path.startsWith('/namespace') || path.startsWith('/labeled/')
    ? namespaceWorker.fetch(new Request(url, init), env)
    : exports.default.fetch(url, init)
}

function unavailable() {
  throw new Error('network failure')
}

async function firstPage(path: string) {
  const page: unknown = await (await call(path)).json()
  if (
    !page ||
    typeof page !== 'object' ||
    !('cursor' in page) ||
    typeof page.cursor !== 'string' ||
    !page.cursor
  ) {
    throw new Error('Missing KV cursor')
  }
  return { page, cursor: page.cursor }
}

it.each([0, 85, 86, 250])(
  'reads %i three-byte characters from the environment in one lookup',
  async (length) => {
    const greeting = '茶'.repeat(length)
    const read = vi.fn<() => string>().mockReturnValue(greeting)
    const response = await worker.fetch(new Request('https://app/'), {
      get GREETING() {
        return read()
      },
    })
    expect(await response.json()).toMatchObject({ message: greeting })
    expect(read).toHaveBeenCalledOnce()
  },
)

describe('hello-kv Worker on workerd (Vitest)', () => {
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

  it('uses the same decoded key in paths, prefixes, bulk reads and copies', async () => {
    const name = '雪+ tea,%2F'
    const encoded = encodeURIComponent(name)
    const put = await call(`/kv/${encoded.replace('%2B', '+')}`, { method: 'PUT', body: 'green' })
    expect(await put.json()).toEqual({ key: name, status: 'stored' })
    expect(await env.KV.get(name)).toBe('green')
    const bulk = await call(`/kv?key=${encoded}&key=missing&key=${encoded}`)
    expect(await bulk.json()).toEqual(['green', null, 'green'])
    expect(await (await call('/kv?prefix=%E9%9B%AA%2B+')).json()).toEqual({ keys: [name] })
    expect(await (await call(`/namespace/${encoded}`)).text()).toBe('green')
    expect(await (await call(`/namespace?keys=${encoded}`)).json()).toEqual([
      { value: 'green', metadata: null },
    ])
    expect((await call(`/namespace/copy?from=${encoded}`, { method: 'PUT' })).status).toBe(204)
    expect(await env.KV.get('copy')).toBe('green')
  })

  it('rejects malformed encodings and unsafe time values without replacing data', async () => {
    await env.KV.put('kept', 'original')
    const paths = [
      '/kv/%FF',
      '/namespace/%zz',
      '/kv/kept?ttl=9007199254740992',
      '/namespace/kept?expiration=1000000000',
      '/namespace/kept?expiration=18446744073709551615',
      '/namespace/kept?from=%FF',
    ]
    const responses = await Promise.all(
      paths.map((path) => call(path, { method: 'PUT', body: 'changed' })),
    )
    expect(responses.map((response) => response.status)).toEqual(paths.map(() => 400))
    expect(await env.KV.get('kept')).toBe('original')
    expect((await call('/kv?prefix=%ff')).status).toBe(400)
    expect((await call('/namespace?prefix=%zz')).status).toBe(400)
  })

  it('explains the invalid time field and gives relative TTL precedence', async () => {
    const past = await call('/namespace/expiry?expiration=1000000000', { method: 'PUT' })
    expect(past.status).toBe(400)
    expect(await past.text()).toContain('at least 60 seconds in the future')
    const invalid = await call('/namespace/expiry?cache_ttl=10')
    expect(invalid.status).toBe(400)
    expect(await invalid.text()).toContain('cache_ttl')
    const put = await call('/namespace/expiry?expiration=1000000000&ttl=120', {
      method: 'PUT',
      body: 'relative',
    })
    expect(put.status).toBe(204)
    expect(await env.KV.get('expiry')).toBe('relative')
  })

  it('follows empty KV pages and rejects a cycle before requesting a cursor twice', async () => {
    const list = vi.fn<() => Promise<unknown>>()
    const KV = { get: unavailable, put: unavailable, delete: unavailable, list }
    const fetch = () => worker.fetch(new Request('https://app/kv?prefix=page:'), { KV })
    const first = { keys: [{ name: 'page:a' }], list_complete: false, cursor: 'x+/=' }
    const empty = { keys: [], list_complete: false, cursor: 'y' }
    const last = { keys: [{ name: 'page:b' }], list_complete: true }
    list.mockResolvedValueOnce(first).mockResolvedValueOnce(empty).mockResolvedValueOnce(last)
    expect(await (await fetch()).json()).toEqual({ keys: ['page:a', 'page:b'] })
    expect(list.mock.calls).toEqual([
      [{ prefix: 'page:' }],
      [{ prefix: 'page:', cursor: 'x+/=' }],
      [{ prefix: 'page:', cursor: 'y' }],
    ])

    list.mockClear().mockResolvedValueOnce(first).mockResolvedValueOnce(empty)
    list.mockResolvedValueOnce(first).mockResolvedValueOnce(last)
    const response = await fetch()
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('Internal Server Error')
    expect(list).toHaveBeenCalledTimes(3)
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
    const { page, cursor } = await firstPage('/namespace?prefix=page:&limit=1')
    expect(page).toEqual({
      keys: [{ name: 'page:a', expiration }],
      list_complete: false,
      cursor,
    })
    const next = await call(`/namespace?prefix=page:&cursor=${encodeURIComponent(cursor)}`)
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

  it('reports cache status independently of KV misses, values and page metadata', async () => {
    const hit = { value: '茶', metadata: { label: '緑茶' }, cacheStatus: 'HIT' }
    const miss = { value: null, metadata: null, cacheStatus: 'MISS' }
    const KV = {
      get: unavailable,
      put: unavailable,
      delete: unavailable,
      getWithMetadata: vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce(hit)
        .mockResolvedValueOnce(miss)
        .mockResolvedValueOnce(
          new Map<string, unknown>([
            ['a', hit],
            ['b', miss],
          ]),
        ),
      list: vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce({ keys: [], list_complete: true, cacheStatus: 'StAlE' })
        .mockResolvedValueOnce({ keys: [], list_complete: true, cacheStatus: 'FUTURE' }),
    }
    const read = async (url: string) => {
      const response = await namespaceWorker.fetch(new Request('https://app' + url), { KV })
      expect(response.status).toBe(200)
      const data: unknown = await response.json()
      return data
    }
    const cached = { value: '茶', metadata: { label: '緑茶' }, cache_status: 'hit' }
    const absent = { value: null, metadata: null, cache_status: 'miss' }
    expect(await read('/namespace/a?type=metadata')).toEqual(cached)
    expect(await read('/namespace/b?type=metadata')).toEqual(absent)
    expect(await read('/namespace?type=metadata&keys=b,a,b')).toEqual([absent, cached, absent])
    const page = { keys: [], list_complete: true, cursor: '', cache_status: 'stale' }
    expect(await read('/namespace')).toEqual(page)
    expect(await read('/namespace?type=metadata')).toEqual({ ...page, cache_status: 'unknown' })
  })

  it('decodes the keys selector while keeping escaped commas inside each key', async () => {
    await env.KV.put('a,b', 'first')
    await env.KV.put('two words', 'second')
    const response = await call('/namespace?%6beys=a%2Cb,two+words,a%2cb&type=text')
    expect(await response.json()).toEqual(['first', 'second', 'first'])
  })

  it.each([
    'keys=a&%6beys=b',
    'keys=a&type=text&typ%65=json',
    'keys=a&cache_ttl=30&cache%5fttl=31',
    'keys=a,,b',
    'keys=a,',
    'keys=a,%ff',
    'keys=a&type=unknown',
  ])('rejects ambiguous or malformed bulk selectors before reading %s', async (query) => {
    const read = vi.fn<typeof unavailable>(unavailable)
    const KV = {
      get: read,
      getWithMetadata: read,
      list: read,
      put: unavailable,
      delete: unavailable,
    }
    const response = await namespaceWorker.fetch(new Request(`https://app/namespace?${query}`), {
      KV,
    })
    expect(response.status).toBe(400)
    expect(read).not.toHaveBeenCalled()
  })

  it('reads ordered text without decoding unrelated metadata on workerd', async () => {
    const key = '雪,tea+'
    const value = '葉'.repeat(2048)
    await env.KV.put(key, value, { metadata: { label: 42 } })
    await env.KV.put('empty', '')
    await env.KV.put('raw', Uint8Array.of(65, 255, 66, 0xe2, 0x82))
    const encoded = encodeURIComponent(key)
    const response = await call(
      `/namespace?keys=empty,${encoded},missing,raw,${encoded}&type=text&cache_ttl=30`,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(['', value, null, 'A\uFFFDB\uFFFD', value])
  })

  it('decodes JSON in Blood and fails the whole batch on invalid data', async () => {
    await env.KV.put('item', '{"id":18446744073709551615,"name":"雪"}')
    await env.KV.put('disabled', 'false')
    await env.KV.put('nothing', 'null')
    await env.KV.put('invalid', '{')
    const response = await call('/namespace?keys=missing,disabled,item,disabled,nothing&type=json')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(
      '[null,false,{"id":18446744073709551615,"name":"雪"},false,null]',
    )
    const bad = await call('/namespace?keys=item,invalid&type=json')
    expect(bad.status).toBe(422)
    expect(await bad.text()).toBe('KV value is not valid JSON')
  })

  it('reports an oversized expanded batch before returning any values', async () => {
    const value = '雪'.repeat(88_000)
    const get = vi
      .fn<() => Promise<Map<string, string>>>()
      .mockResolvedValue(new Map([['x', value]]))
    const KV = { get, list: unavailable, put: unavailable, delete: unavailable }
    const keys = Array.from({ length: 100 }, () => 'x').join(',')
    const response = await namespaceWorker.fetch(
      new Request(`https://app/namespace?keys=${keys}&type=text`),
      { KV },
    )
    expect(response.status).toBe(413)
    expect(await response.text()).toBe('KV batch exceeds 25 MiB')
    expect(get).toHaveBeenCalledOnce()
  })

  it('counts duplicate keys toward the bulk limit', async () => {
    const keys = Array.from({ length: 100 }, () => 'one')
    await env.KV.put('one', '1')
    const path = `/namespace?type=text&keys=${keys.join(',')}`
    expect(await (await call(path)).json()).toEqual(keys.map(() => '1'))
    expect((await call(`${path},one`)).status).toBe(400)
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

  it('pages typed KV metadata and reports incompatible schemas', async () => {
    const metadata = { label: '茶 🍵' }
    await env.KV.put('labels:a', '', { metadata })
    await env.KV.put('labels:b', 'plain')
    const path = '/namespace?prefix=labels:&type=metadata&limit=1'
    const { page, cursor } = await firstPage(path)
    expect(page).toEqual({
      keys: [{ name: 'labels:a', expiration: 0, metadata }],
      list_complete: false,
      cursor,
    })
    const next = await call(`${path}&cursor=${encodeURIComponent(cursor)}`)
    expect(await next.json()).toEqual({
      keys: [{ name: 'labels:b', expiration: 0, metadata: null }],
      list_complete: true,
      cursor: '',
    })
    await env.KV.put('mismatch:a', '', { metadata: { label: 42 } })
    expect((await call('/namespace?prefix=mismatch:&type=metadata')).status).toBe(500)
    expect((await call('/namespace?prefix=mismatch:')).status).toBe(200)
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

  it('streams stored binary data and distinguishes empty values from misses', async () => {
    const bytes = new Uint8Array(65537).fill(255)
    bytes[4096] = 0
    await env.KV.put('downloads/tea', bytes)
    const path = '/download/downloads%2Ftea'
    const response = await call(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    const head = await call(path, { method: 'HEAD' })
    expect(head.body).toBeNull()
    await env.KV.put('downloads/empty', '')
    const empty = await call('/download/downloads/empty')
    expect(empty.status).toBe(200)
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
    expect((await call('/download/downloads/missing')).status).toBe(404)
    expect((await call('/download/%FF')).status).toBe(400)
    expect((await call(path, { method: 'POST' })).status).toBe(405)
  })

  it('preserves typed labels in binary GET and HEAD replies', async () => {
    const label = 'ice/tea\r\n'
    const bytes = Uint8Array.of(0, 255)
    await env.KV.put('downloads/tea', bytes, { metadata: { label } })
    const path = '/labeled/downloads%2Ftea'
    const get = await call(path)
    expect(get.headers.get('x-label')).toBe(encodeURIComponent(label))
    expect(await get.bytes()).toEqual(bytes)
    const head = await call(path, { method: 'HEAD' })
    expect(head.headers.get('x-label')).toBe(encodeURIComponent(label))
    expect(head.body).toBeNull()
    await env.KV.put('downloads/empty', '')
    expect((await call('/labeled/downloads/empty')).headers.has('x-label')).toBe(false)
  })

  it('cancels a download if Blood rejects its metadata schema', async () => {
    const cancel = vi.fn<() => void>()
    const value = new ReadableStream<Uint8Array>({ cancel })
    const getWithMetadata = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      value,
      metadata: { label: false },
    })
    const KV = {
      get: unavailable,
      put: unavailable,
      delete: unavailable,
      list: unavailable,
      getWithMetadata,
    }
    const response = await namespaceWorker.fetch(new Request('https://app/labeled/bad'), { KV })
    expect(response.status).toBe(500)
    expect(getWithMetadata).toHaveBeenCalledExactlyOnceWith('bad', { type: 'stream' })
    expect(cancel).toHaveBeenCalledOnce()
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

  it('writes a new label and TTL with a binary reader without changing the source', async () => {
    const bytes = Uint8Array.of(0, 255, 192, 128)
    const label = 'a "b" & c'
    await env.KV.put('original', bytes, { metadata: { label: 'original' } })
    const path = `/namespace/labeled?from=original&label=${encodeURIComponent(label)}&ttl=120`
    expect((await call(path, { method: 'PUT' })).status).toBe(204)
    const stored = await call('/labeled/labeled')
    expect(stored.headers.get('x-label')).toBe(encodeURIComponent(label))
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(bytes)
    const source = await call('/labeled/original')
    expect(source.headers.get('x-label')).toBe('original')
    expect(new Uint8Array(await source.arrayBuffer())).toEqual(bytes)
    const list = await call('/namespace?prefix=labeled')
    expect(await list.text()).toMatch(/"expiration":[1-9]\d+/)
  })

  it.each([
    { failure: 'a source error', blocks: 1, status: 500 },
    { failure: 'a value over 25 MiB', blocks: 25, status: 413 },
  ])('never starts a KV write after $failure', async ({ blocks, status }) => {
    const cancel = vi.fn<() => void>()
    const block = new Uint8Array(1024 * 1024)
    let reads = 0
    const value = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (reads++ < blocks) controller.enqueue(block)
          else if (blocks === 1) throw new Error('read failed')
          else if (reads === blocks + 1) controller.enqueue(Uint8Array.of(1))
          else throw new Error('read past the limit')
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const put = vi.fn<() => void>(unavailable)
    const KV = { get: () => Promise.resolve(value), put, delete: unavailable, list: unavailable }
    const request = new Request('https://app/namespace/copy?from=source&label=test', {
      method: 'PUT',
    })
    const response = await namespaceWorker.fetch(request, { KV })
    expect(response.status).toBe(status)
    expect(put).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(status === 413 ? 1 : 0)
  })

  it('cancels the unread source and keeps the metadata error even if cleanup fails', async () => {
    const cancel = vi.fn<() => void>(unavailable)
    const pull = vi.fn<() => void>(unavailable)
    const stream = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 })
    const get = vi.fn<() => Promise<ReadableStream<Uint8Array>>>().mockResolvedValue(stream)
    const put = vi.fn<() => void>(unavailable)
    const KV = { get, put, delete: unavailable, list: unavailable }
    const path = `https://app/namespace/copy?from=source&label=${'a'.repeat(1024)}`
    const response = await namespaceWorker.fetch(new Request(path, { method: 'PUT' }), { KV })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('metadata exceeds 1024 bytes')
    expect(get).toHaveBeenCalledExactlyOnceWith('source', { type: 'stream' })
    expect(pull).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('maps missing bindings and host failures to errors rather than KV misses', async () => {
    const reason = { status: 429, retryable: true }
    const throttled = () =>
      Promise.reject(Object.assign(new Error('KV GET failed: 429 Too Many Requests'), reason))
    const request = new Request('https://example.com/namespace/key')
    const missing = await namespaceWorker.fetch(request.clone(), {})
    expect(missing.status).toBe(500)
    expect(await missing.text()).toBe('KV binding not found')
    const failed = await namespaceWorker.fetch(request, {
      KV: { get: throttled, put: throttled, delete: throttled, list: throttled },
    })
    expect(failed.status).toBe(500)
    expect(await failed.text()).toBe(
      'kv.get: {"name":"Error","message":"KV GET failed: 429 Too Many Requests","status":429,"retryable":true}',
    )
  })

  it('returns 405 for unsupported methods and 404 for unknown routes', async () => {
    expect((await call('/', { method: 'POST' })).status).toBe(405)
    expect((await call('/missing')).status).toBe(404)
  })
})

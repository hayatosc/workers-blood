import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ABI_KIND_RESPONSE_MANUAL, decodeResponse, encodeRequest } from '../../js/abi.ts'
import { runFetchCall } from '../../js/fetch.ts'
import { Invocation, Streams } from '../../js/invocation.ts'
import type { R2MultipartUploadLike } from '../../js/r2.ts'
import worker from '../../examples/r2-objects/worker.ts'
import { createWorker } from '../../js/worker.ts'
import fixture from '../workerd/http/app.wasm'

afterEach(reset)

const bucketWorker = createWorker(fixture)

const call = (path: string, init?: RequestInit) => {
  const url = `http://example.com${path}`
  return path.startsWith('/bucket')
    ? bucketWorker.fetch(new Request(url, init), env)
    : exports.default.fetch(url, init)
}

describe('r2-objects Worker on local R2', () => {
  it('supports CRUD and ETag conditional PUT/GET on real R2', async () => {
    const put1 = await call('/objects/doc.txt', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'first-version',
    })
    expect(put1.status).toBe(200)
    const etag1 = put1.headers.get('etag')
    if (!etag1) throw new Error('expected etag header on initial PUT')

    const direct = await env.BUCKET.get('doc.txt')
    if (!direct) throw new Error('expected doc.txt in R2 bucket')
    expect(await direct.text()).toBe('first-version')

    const stale = await call('/objects/doc.txt', {
      method: 'PUT',
      headers: { 'if-match': 'stale-etag' },
      body: 'should-fail',
    })
    expect(stale.status).toBe(412)

    const put2 = await call('/objects/doc.txt', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'if-match': etag1 },
      body: 'second-version',
    })
    expect(put2.status).toBe(200)
    const etag2 = put2.headers.get('etag')
    expect(etag2).toBeTruthy()
    expect(etag2).not.toBe(etag1)

    const got = await call('/objects/doc.txt')
    expect(got.status).toBe(200)
    expect(got.headers.get('etag')).toBe(etag2)
    expect(await got.text()).toBe('second-version')

    const del = await call('/objects/doc.txt', { method: 'DELETE' })
    expect(del.status).toBe(204)
    expect((await call('/objects/doc.txt')).status).toBe(404)
  })

  it.each([
    ['If-Match', '"stale"'],
    ['If-None-Match', '*'],
    ['If-Unmodified-Since', 'Fri, 01 Jan 2021 00:00:00 GMT'],
  ])('preserves every object when R2 cannot enforce %s', async (field, value) => {
    const original = await env.BUCKET.put('report', 'keep')
    const other = await env.BUCKET.put('other', 'keep this too')
    const headers = { [field]: value }
    const replies = await Promise.all([
      call('/objects/report', { method: 'DELETE', headers }),
      call('/bucket/report', { method: 'DELETE', headers }),
      call('/bucket', { method: 'DELETE', headers, body: JSON.stringify(['other', 'report']) }),
      call('/multipart/report', { method: 'POST', headers, body: 'replace' }),
    ])
    expect(replies.map(({ status }) => status)).toEqual([400, 400, 400, 400])
    expect((await env.BUCKET.head('report'))?.version).toBe(original.version)
    expect((await env.BUCKET.head('other'))?.version).toBe(other.version)
  })

  it('deletes only named keys after validating the entire batch', async () => {
    const remove = (keys: string[]) =>
      call('/bucket', { method: 'DELETE', body: JSON.stringify(keys) })
    const uploads = await Promise.all(
      ['one', 'two', 'keep'].map((key) => call(`/bucket/${key}`, { method: 'PUT', body: key })),
    )
    expect(uploads.map((res) => res.status)).toEqual([200, 200, 200])
    expect((await remove(['one', ''])).status).toBe(400)
    expect((await remove(Array.from({ length: 1001 }, () => 'one'))).status).toBe(400)
    expect((await call('/bucket/one')).status).toBe(200)
    expect((await remove(['one', 'missing', 'two'])).status).toBe(204)
    expect((await call('/bucket/one')).status).toBe(404)
    expect((await call('/bucket/two')).status).toBe(404)
    expect(await (await call('/bucket/keep')).text()).toBe('keep')
  })

  it('uses one decoded key for native R2, both APIs and bulk deletion', async () => {
    const key = '雪+ tea/file%2F.txt'
    const path = encodeURIComponent(key).replace('%2B', '+')
    expect((await call(`/objects/${path}`, { method: 'PUT', body: 'hello' })).status).toBe(200)
    expect(await (await env.BUCKET.get(key))?.text()).toBe('hello')
    expect(await (await call(`/bucket/${path}`)).text()).toBe('hello')
    const prefix = '%E9%9B%AA%2B+tea%2F'
    expect(await (await call(`/objects?prefix=${prefix}`)).text()).toBe(key)
    expect(await (await call(`/bucket?prefix=${prefix}&delimiter=%2F`)).json()).toMatchObject({
      objects: [{ key }],
    })
    const removed = await call('/bucket', { method: 'DELETE', body: JSON.stringify([key]) })
    expect(removed.status).toBe(204)
    expect((await call(`/objects/${path}`)).status).toBe(404)
  })

  it('follows a bounded listing through the opaque continuation cursor', async () => {
    const prefix = 'pages/'
    const keys = ['a', 'b', 'c'].map((name) => prefix + name)
    const saved = await Promise.all(
      keys.map((key) => call(`/bucket/${encodeURIComponent(key)}`, { method: 'PUT', body: key })),
    )
    expect(saved.map(({ status }) => status)).toEqual([200, 200, 200])
    const list = async (cursor?: string): Promise<unknown> => {
      const query = new URLSearchParams({ prefix, limit: '2' })
      if (cursor) query.set('cursor', cursor)
      const response = await call(`/bucket?${query}`)
      expect(response.status).toBe(200)
      return response.json()
    }
    const first = await list()
    expect(first).toMatchObject({
      objects: [{ key: 'pages/a' }, { key: 'pages/b' }],
      truncated: true,
    })
    if (
      !first ||
      typeof first !== 'object' ||
      !('cursor' in first) ||
      typeof first.cursor !== 'string'
    ) {
      throw new Error('missing R2 cursor')
    }
    const last = await list(first.cursor)
    expect(last).toMatchObject({ objects: [{ key: 'pages/c' }], truncated: false })
  })

  it.each(['all', 'http', 'custom', 'none'])(
    'paginates after a literal key and selects %s metadata',
    async (include) => {
      const prefix = 'records/'
      const startAfter = prefix + 'a +%2F茶'
      const keys = [prefix + 'a +%2Fz', startAfter, startAfter + '-1', startAfter + '-2']
      const headers = { 'content-type': 'text/records', 'x-author': 'Ada' }
      const saved = await Promise.all(
        keys.map((key) =>
          call('/bucket/' + encodeURIComponent(key), { method: 'PUT', headers, body: key }),
        ),
      )
      expect(saved.map(({ status }) => status)).toEqual([200, 200, 200, 200])
      const query = new URLSearchParams({ prefix, startAfter, include, limit: '1' })
      const list = async (key: string, truncated: boolean): Promise<unknown> => {
        const response = await call('/bucket?' + query.toString())
        expect(response.status).toBe(200)
        const page: unknown = await response.json()
        expect(page).toMatchObject({ objects: [{ key }], truncated })
        expect(page).toHaveProperty(
          'objects.0.http_metadata.content_type',
          include === 'all' || include === 'http' ? 'text/records' : null,
        )
        expect(page).toHaveProperty(
          'objects.0.custom_metadata',
          include === 'all' || include === 'custom' ? { author: 'Ada' } : {},
        )
        return page
      }
      const first = await list(keys[2], true)
      if (
        !first ||
        typeof first !== 'object' ||
        !('cursor' in first) ||
        typeof first.cursor !== 'string' ||
        !first.cursor
      )
        throw new Error('missing cursor')
      query.set('cursor', first.cursor)
      await list(keys[3], false)
    },
  )

  it.each([
    'include=',
    'include=bad',
    'include=all&%69nclude=http',
    'startAfter=',
    'startAfter=a&start%41fter=b',
    'startAfter=%FF',
    'startAfter=' + 'a'.repeat(1025),
  ])('rejects invalid metadata and start key selectors %#', async (query) => {
    expect((await call('/bucket?' + query)).status).toBe(400)
  })

  it.each(['0', '1001', '4294967296', '-1', '1.5', ''])(
    'rejects invalid listing limit %s',
    async (limit) => {
      expect((await call(`/bucket?limit=${limit}`)).status).toBe(400)
    },
  )

  it('rejects duplicate R2 selectors after decoding query names', async () => {
    await env.BUCKET.put('report', 'data')
    const paths = [
      '/objects?prefix=a&pr%65fix=b',
      '/bucket?prefix=&prefix=a',
      '/bucket?delimiter=/&d%65limiter=-',
      '/bucket?cursor=&cu%72sor=next',
      '/bucket?%6cimit=2&limit=2',
      '/bucket/report?metadata&%6Detadata=1',
    ]
    const replies = await Promise.all(paths.map((path) => call(path)))
    expect(replies.map(({ status }) => status)).toEqual(paths.map(() => 400))
    const head = await call('/bucket/report?m%65tadata')
    expect(await head.json()).toMatchObject({ key: 'report', size: 4 })
    const page = await call('/bucket?pr%65fix=rep&%6Cimit=1')
    expect(await page.json()).toMatchObject({ objects: [{ key: 'report' }] })
  })

  it('rejects invalid encoded paths and listing fields rather than using raw names', async () => {
    expect((await call('/bucket/%FF', { method: 'PUT', body: 'text' })).status).toBe(400)
    expect((await call('/objects/%zz', { method: 'DELETE' })).status).toBe(400)
    expect((await call('/objects?prefix=%FF')).status).toBe(400)
    expect((await call('/bucket?cursor=%GG')).status).toBe(400)
  })

  it('uploads small objects without creating undersized non-final parts', async () => {
    const path = encodeURIComponent('small/緑茶')
    const result = await call(`/multipart/${path}`, { method: 'POST', body: 'tea' })
    expect(result.status).toBe(200)
    expect(await (await env.BUCKET.get('small/緑茶'))?.text()).toBe('tea')
    const empty = await call('/multipart/empty', { method: 'POST', body: '' })
    expect(empty.status).toBe(200)
    expect(await (await env.BUCKET.get('empty'))?.text()).toBe('')
  })

  it('shares quoted ETags across simple and streaming R2 paths', async () => {
    const key = '/objects/guarded'
    const initial = await call('/bucket/guarded', { method: 'PUT', body: 'keep' })
    const tag = initial.headers.get('etag')
    if (!tag) throw new Error('missing HTTP ETag')
    const guarded = (headers: Record<string, string>) =>
      call(key, { method: 'PUT', headers, body: 'wrong' })
    expect((await guarded({ 'if-none-match': tag })).status).toBe(412)
    expect((await guarded({ 'if-none-match': 'W/' + tag })).status).toBe(412)
    const cached = await call(key, { headers: { 'if-none-match': tag } })
    expect(cached.status).toBe(304)
    expect(cached.headers.get('etag')).toBe(tag)
    expect(cached.body).toBeNull()
    const existing = await call(key, { headers: { 'if-none-match': '*' } })
    expect(existing.status).toBe(304)
    expect(existing.headers.get('etag')).toBe(tag)
    expect((await guarded({ 'if-match': '*', 'if-none-match': tag })).status).toBe(400)
    expect((await guarded({ 'if-none-match': tag + ', "other"' })).status).toBe(400)
    expect((await guarded({ 'if-match': '"*"' })).status).toBe(400)
    expect((await guarded({ 'if-unmodified-since': 'Fri, 01 Jan 2021 00:00:00 GMT' })).status).toBe(
      400,
    )
    const read = await call(key, { headers: { 'if-match': tag } })
    expect(read.headers.get('etag')).toBe(tag)
    expect(await read.text()).toBe('keep')
    const updated = await call(key, { method: 'PUT', headers: { 'if-match': tag }, body: 'new' })
    expect(updated.status).toBe(200)
    const raw = await updated.text()
    expect(updated.headers.get('etag')).toBe('"' + raw + '"')
    expect((await call(key, { headers: { 'if-match': raw } })).status).toBe(200)
    const copied = await call('/bucket/guarded', { headers: { 'if-match': '"' + raw + '"' } })
    expect(await copied.text()).toBe('new')
  })

  it('uses wildcard ETags as existence conditions through WKR1', async () => {
    const path = '/objects/existence'
    const create = () =>
      call(path, { method: 'PUT', headers: { 'if-none-match': '*' }, body: 'created' })
    const replace = () =>
      call(path, { method: 'PUT', headers: { 'if-match': '*' }, body: 'replaced' })
    expect((await replace()).status).toBe(412)
    expect((await create()).status).toBe(200)
    expect((await create()).status).toBe(412)
    expect((await replace()).status).toBe(200)
    expect(await (await call(path, { headers: { 'if-match': '*' } })).text()).toBe('replaced')
    expect((await call(path, { method: 'DELETE' })).status).toBe(204)
    expect((await replace()).status).toBe(412)
    expect((await create()).status).toBe(200)
  })

  it('preserves stored gzip bytes and HTTP metadata on previews, downloads and validation', async () => {
    const input: ReadableStream<ArrayBuffer | ArrayBufferView> = new Blob([
      '雪'.repeat(10000),
    ]).stream()
    const gzip = await new Response(input.pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
    const headers = {
      'content-type': 'text/plain',
      'content-language': 'ja',
      'content-disposition': 'inline',
      'content-encoding': 'gzip',
      'cache-control': 'public, max-age=600',
    }
    const expiry = 1900000000000
    const saved = await call('/bucket/stored.gz', {
      method: 'PUT',
      body: gzip.slice(0),
      headers: { ...headers, 'x-cache-expiry-ms': String(expiry), 'x-author': 'private' },
    })
    expect(saved.status).toBe(200)
    const etag = saved.headers.get('etag')
    if (!etag) throw new Error('missing gzip ETag')
    const path = '/download/stored.gz'
    const preview = await call('/bucket/stored.gz', { encodeResponseBody: 'manual' })
    const full = await call(path, { encodeResponseBody: 'manual' })
    const head = await call(path, { method: 'HEAD' })
    const range = await call(path, {
      headers: { range: 'bytes=0-1' },
      encodeResponseBody: 'manual',
    })
    for (const response of [preview, full, head, range]) {
      for (const [name, value] of Object.entries(headers))
        expect(response.headers.get(name)).toBe(value)
      expect(response.headers.get('expires')).toBe(new Date(expiry).toUTCString())
      expect(response.headers.has('x-author')).toBe(false)
      expect(response.headers.get('etag')).toBe(etag)
    }
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(new Uint8Array(gzip))
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(new Uint8Array(gzip))
    expect(await (await call(path)).text()).toBe('雪'.repeat(10000))
    expect(head.body).toBeNull()
    expect(range.status).toBe(206)
    expect(range.headers.get('content-range')).toBe(`bytes 0-1/${gzip.byteLength}`)
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(Uint8Array.of(31, 139))
    const unchanged = await call(path, { headers: { 'if-none-match': etag } })
    expect(unchanged.status).toBe(304)
    expect(unchanged.body).toBeNull()
    expect(unchanged.headers.get('cache-control')).toBe(headers['cache-control'])
    expect(unchanged.headers.get('expires')).toBe(new Date(expiry).toUTCString())
    expect(unchanged.headers.get('etag')).toBe(etag)
    expect(unchanged.headers.has('content-encoding')).toBe(false)
    expect(unchanged.headers.has('content-type')).toBe(false)
  })

  it.each(['fetch.send', 'fetch.stream'])(
    'keeps an encoded range intact through %s',
    async (op) => {
      const path = '/bucket/range.gz'
      const source: ReadableStream<ArrayBuffer | ArrayBufferView> = new Blob(['hello']).stream()
      const body = await new Response(
        source.pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer()
      const put = await call(path, { method: 'PUT', headers: { 'content-encoding': 'gzip' }, body })
      expect(put.status).toBe(200)
      const ctx = new Invocation({})
      const req = await encodeRequest(
        new Request('https://app/download/range.gz', { headers: { range: 'bytes=0-1' } }),
      )
      const target = ctx.save(exports.default).id
      const frame = await runFetchCall(
        op,
        { target, redirect: 'manual', encode_response_body: 'manual' },
        req,
        ctx,
      )
      expect(frame[4]).toBe(ABI_KIND_RESPONSE_MANUAL)
      const response = decodeResponse(frame)
      expect(response.status).toBe(206)
      expect(response.headers.get('content-encoding')).toBe('gzip')
      const result =
        op === 'fetch.stream'
          ? new Response(
              ctx.streams.take(Number(new TextDecoder().decode(await response.arrayBuffer()))),
            )
          : response
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(Uint8Array.of(31, 139))
    },
  )

  it('downloads large objects and ranges without the preview limit', async () => {
    const key = 'large/雪 + notes'
    const path = `/download/${encodeURIComponent(key)}`
    const text = 'AB'.repeat(524288) + '雪!'
    const saved = await call(`/bucket/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: text,
      headers: { 'content-type': 'text/plain' },
    })
    const etag = saved.headers.get('etag')
    if (!etag) throw new Error('missing upload ETag')
    const get = (headers: Record<string, string>) => call(path, { headers })
    const full = await get({ 'if-match': etag })
    expect(full.status).toBe(200)
    expect(full.headers.get('etag')).toBe(etag)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-type')).toBe('text/plain')
    expect(await full.text()).toBe(text)
    const range = await get({ range: 'bytes=2-' })
    expect(range.status).toBe(206)
    expect(range.headers.get('content-range')).toBe('bytes 2-1048579/1048580')
    expect(await range.text()).toBe(text.slice(2))
    const cached = await get({ 'if-none-match': etag, range: 'bytes=2-' })
    expect(cached.status).toBe(304)
    expect(cached.body).toBeNull()
    expect((await get({ 'if-match': '"stale"' })).status).toBe(412)
    const head = await call(path, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect(head.headers.get('etag')).toBe(etag)
    expect(head.headers.get('content-length')).toBe(String(new TextEncoder().encode(text).length))
    expect((await call(path, { method: 'HEAD', headers: { 'if-none-match': etag } })).status).toBe(
      304,
    )
  })

  it('distinguishes a zero-byte download from a missing or invalid key', async () => {
    const path = '/download/blank'
    expect((await call(path)).status).toBe(404)
    expect((await call(path, { method: 'HEAD' })).status).toBe(404)
    expect((await call(path, { method: 'POST' })).status).toBe(405)
    expect((await call('/download/%FF')).status).toBe(400)
    expect((await call('/bucket/blank', { method: 'PUT', body: '' })).status).toBe(200)
    const empty = await call(path)
    expect(empty.status).toBe(200)
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
  })

  it('streams copies above the preview limit with metadata and destination conditions', async () => {
    const source = encodeURIComponent('original/雪 + notes')
    const payload = 'a'.repeat(1024 * 1024) + '雪'
    const upload = (body: string) =>
      call(`/bucket/${source}`, {
        method: 'PUT',
        body,
        headers: { 'content-type': 'text/custom', 'x-author': 'Ada' },
      })
    const copy = (headers?: Record<string, string>) =>
      call(`/bucket/copy?from=${source}`, { method: 'PUT', headers })
    expect((await copy()).status).toBe(404)
    expect((await upload(payload)).status).toBe(200)
    const saved = await copy()
    expect(saved.status).toBe(200)
    const etag = saved.headers.get('etag')
    if (!etag) throw new Error('missing copy ETag')
    expect(await saved.json()).toMatchObject({
      key: 'copy',
      size: 1024 * 1024 + 3,
      custom_metadata: { author: 'Ada' },
      http_metadata: { content_type: 'text/custom' },
    })
    expect((await upload('replacement')).status).toBe(200)
    expect((await copy({ 'x-md5': '5d41402abc4b2a76b9719d911017c592' })).status).toBe(500)
    expect((await copy({ 'if-none-match': '*' })).status).toBe(412)
    expect(await (await env.BUCKET.get('copy'))?.text()).toBe(payload)
    expect((await copy({ 'if-match': etag })).status).toBe(200)
    expect(await (await env.BUCKET.get('copy'))?.text()).toBe('replacement')
    expect(
      (await call(`/bucket/copy?from=${source}`, { method: 'PUT', body: 'conflict' })).status,
    ).toBe(400)
    expect((await call('/bucket/copy?from=%ff', { method: 'PUT' })).status).toBe(400)
    expect((await call(`/bucket/copy?from=${source}&%66rom=two`, { method: 'PUT' })).status).toBe(
      400,
    )
    expect(await (await env.BUCKET.get('copy'))?.text()).toBe('replacement')
  })

  it('copies an empty object as a successful zero-byte write', async () => {
    expect((await call('/bucket/empty-source', { method: 'PUT' })).status).toBe(200)
    const response = await call('/bucket/empty-copy?from=empty-source', { method: 'PUT' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ key: 'empty-copy', size: 0 })
    expect(await (await env.BUCKET.get('empty-copy'))?.text()).toBe('')
  })

  it('guards writes and copies against unsupported dates unless If-Match takes precedence', async () => {
    const original = await env.BUCKET.put('dest', 'old')
    await env.BUCKET.put('source', 'source')
    const stale = { 'if-unmodified-since': 'Fri, 01 Jan 2021 00:00:00 GMT' }
    const path = '/bucket/dest'
    const copy = path + '?from=source'
    expect((await call(path, { method: 'PUT', headers: stale, body: 'new' })).status).toBe(400)
    expect((await call(copy, { method: 'PUT', headers: stale })).status).toBe(400)
    const both = { ...stale, 'if-match': '"stale"' }
    expect((await call(copy, { method: 'PUT', headers: both })).status).toBe(412)
    expect((await env.BUCKET.head('dest'))?.version).toBe(original.version)
    const current = (await call(path)).headers.get('etag')
    if (!current) throw new Error('missing HTTP ETag')
    const headers = { ...stale, 'if-match': current }
    expect((await call(copy, { method: 'PUT', headers })).status).toBe(200)
    expect(await (await env.BUCKET.get('dest'))?.text()).toBe('source')
  })

  it('commits conditional bucket writes atomically with their metadata', async () => {
    const path = '/bucket/conditional'
    const put = (body: string, headers: Record<string, string>) =>
      call(path, { method: 'PUT', body, headers: { 'x-author': body, ...headers } })
    const created = await put('first', { 'if-none-match': '*' })
    expect(created.status).toBe(200)
    const tag = created.headers.get('etag')
    if (!tag) throw new Error('Missing ETag')
    expect((await put('duplicate', { 'if-none-match': '*' })).status).toBe(412)
    expect((await put('same', { 'if-none-match': tag })).status).toBe(412)
    const updated = await put('second', { 'if-match': tag })
    expect(updated.status).toBe(200)
    expect(updated.headers.get('etag')).not.toBe(tag)
    expect((await put('stale', { 'if-match': tag })).status).toBe(412)
    expect(await (await call(path)).text()).toBe('second')
    expect(await (await call(`${path}?metadata`)).json()).toMatchObject({
      http_etag: updated.headers.get('etag'),
      custom_metadata: { author: 'second' },
    })
  })

  it.each(['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'])(
    'verifies %s on a conditional upload and a streamed copy',
    async (algorithm) => {
      const field = algorithm.replace('-', '').toLowerCase()
      const key = 'digest/' + field
      const path = '/bucket/' + key
      const body = Uint8Array.of(255, 0, 1, 99, 33)
      const hash = new Uint8Array(await crypto.subtle.digest(algorithm, body))
      const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
      const headers = { ['x-' + field]: hex.toUpperCase(), 'if-none-match': '*' }
      const put = await call(path, { method: 'PUT', headers, body })
      expect(put.status).toBe(200)
      const expected = { checksums: { [field]: hex } }
      expect(await put.json()).toMatchObject(expected)
      expect(await (await call(path + '?metadata')).json()).toMatchObject(expected)
      expect(await (await call('/bucket?prefix=' + encodeURIComponent(key))).json()).toMatchObject({
        objects: [expected],
      })
      const copy = await call('/bucket/copy-' + field + '?from=' + encodeURIComponent(key), {
        method: 'PUT',
        headers,
      })
      expect(copy.status).toBe(200)
      expect(await copy.json()).toMatchObject(expected)
      expect(await (await call('/bucket/copy-' + field)).arrayBuffer()).toStrictEqual(body.buffer)
      const mismatch = await call(path, {
        method: 'PUT',
        headers: { ['x-' + field]: hex },
        body: 'other',
      })
      expect(mismatch.ok).toBe(false)
      expect(await (await call(path)).arrayBuffer()).toStrictEqual(body.buffer)
    },
  )

  it('rejects pairs of upload digests including repeated headers', async () => {
    const fields: [string, number][] = [
      ['md5', 32],
      ['sha1', 40],
      ['sha256', 64],
      ['sha384', 96],
      ['sha512', 128],
    ]
    await Promise.all(
      fields.flatMap(([first, width]) =>
        fields.map(async ([second, length]) => {
          const headers = new Headers()
          headers.append('X-' + first, 'F'.repeat(width))
          headers.append('x-' + second, 'a'.repeat(length))
          const response = await call('/bucket/copy?from=missing', { method: 'PUT', headers })
          expect(response.status).toBe(400)
        }),
      ),
    )
  })

  it.each<Record<string, string>>([
    { 'x-sha256': 'f'.repeat(63) },
    { 'x-sha256': 'g'.repeat(64) },
    { 'x-md5': '' },
    { 'x-md5': '0'.repeat(32), 'x-sha1': '1'.repeat(40) },
  ])('rejects digest headers %# before fetching a copy source', async (headers) => {
    const response = await call('/bucket/invalid-copy?from=absent', { method: 'PUT', headers })
    expect(response.status).toBe(400)
    expect(await env.BUCKET.head('invalid-copy')).toBeNull()
  })

  it.each([0, 9_223_372_036_854])('preserves an R2 cache expiry at %i ms', async (ms) => {
    const saved = await call('/bucket/expiry', {
      method: 'PUT',
      body: 'data',
      headers: { 'x-cache-expiry-ms': String(ms) },
    })
    expect(saved.status).toBe(200)
    const metadata = await call('/bucket/expiry?metadata')
    expect(await metadata.json()).toMatchObject({ http_metadata: { cache_expiry_ms: ms } })
    const result = await call('/download/expiry', { method: 'HEAD' })
    expect(result.headers.get('expires')).toBe(new Date(ms).toUTCString())
  })

  it.each(['-1', '9223372036855'])(
    'rejects an unrepresentable R2 cache expiry %s before replacing the object',
    async (expiry) => {
      const original = await env.BUCKET.put('keep', 'old')
      const response = await call('/bucket/keep', {
        method: 'PUT',
        body: 'update',
        headers: { 'x-cache-expiry-ms': expiry },
      })
      expect(response.status).toBe(400)
      expect((await env.BUCKET.head('keep'))?.version).toBe(original.version)
    },
  )

  it('round-trips bucket metadata, MD5, streamed bytes and a delimited listing', async () => {
    const path = '/bucket/notes/a.txt'
    expect((await call(path)).status).toBe(404)
    expect((await call(`${path}?metadata`)).status).toBe(404)
    const put = await call(path, {
      method: 'PUT',
      body: 'hello',
      headers: {
        'content-type': 'text/plain',
        'content-language': 'en',
        'content-disposition': 'inline',
        'content-encoding': 'identity',
        'cache-control': 'public, max-age=3600',
        'x-cache-expiry-ms': '1900000000000',
        'x-author': 'Ada',
        'x-md5': '5d41402abc4b2a76b9719d911017c592',
      },
    })
    expect(put.status).toBe(200)
    const metadata: unknown = await put.json()
    expect(metadata).toHaveProperty('version', expect.any(String))
    expect(metadata).toHaveProperty('uploaded_ms', expect.any(Number))
    expect(metadata).toMatchObject({
      key: 'notes/a.txt',
      size: 5,
      etag: '5d41402abc4b2a76b9719d911017c592',
      checksums: { md5: '5d41402abc4b2a76b9719d911017c592' },
      http_etag: '"5d41402abc4b2a76b9719d911017c592"',
      http_metadata: {
        content_type: 'text/plain',
        content_language: 'en',
        content_disposition: 'inline',
        content_encoding: 'identity',
        cache_control: 'public, max-age=3600',
        cache_expiry_ms: 1900000000000,
      },
      custom_metadata: { author: 'Ada' },
    })
    const bad = await call(path, {
      method: 'PUT',
      body: 'wrong',
      headers: { 'x-md5': '5d41402abc4b2a76b9719d911017c592' },
    })
    expect(bad.status).toBe(500)
    expect(await (await call(`${path}?metadata`)).json()).toEqual(metadata)
    const got = await call(path)
    expect(got.headers.get('etag')).toBe('"5d41402abc4b2a76b9719d911017c592"')
    expect(await got.text()).toBe('hello')

    const payload = new Uint8Array(8193).fill(255)
    const nested = '/bucket/notes/nested/b.bin'
    expect((await call(nested, { method: 'PUT', body: payload })).status).toBe(200)
    expect(new Uint8Array(await (await call(nested)).arrayBuffer())).toEqual(payload)
    const large = new Uint8Array(1024 * 1024 + 1)
    expect((await call(nested, { method: 'PUT', body: large })).status).toBe(200)
    expect((await call(nested)).status).toBe(413)
    const preview = await call(nested, { headers: { range: 'bytes=-4' } })
    expect(preview.status).toBe(206)
    expect(preview.headers.get('content-range')).toBe('bytes 1048573-1048576/1048577')
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(large.slice(-4))
    const page = await call('/bucket?prefix=notes/&delimiter=/')
    expect(await page.json()).toEqual({
      objects: [metadata],
      truncated: false,
      cursor: null,
      delimited_prefixes: ['notes/nested/'],
    })
    expect((await call(path, { method: 'DELETE' })).status).toBe(204)
    expect(await env.BUCKET.head('notes/a.txt')).toBeNull()
    expect((await call(nested, { method: 'DELETE' })).status).toBe(204)
  })

  it('uses a strong If-Range validator and reapplies ordinary preconditions on a mismatch', async () => {
    const key = 'resume'
    const put = await call('/bucket/' + key, { method: 'PUT', body: 'abcdef' })
    const tag = put.headers.get('etag')
    if (!tag) throw new Error('Missing ETag')
    const get = (validator: string, extra?: Record<string, string>) =>
      call('/download/' + key, { headers: { range: 'bytes=1-3', 'if-range': validator, ...extra } })
    const partial = await get(tag, { 'if-match': '"a,b", ' + tag, 'if-none-match': '"old"' })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 1-3/6')
    expect(await partial.text()).toBe('bcd')
    await Promise.all(
      ['W/' + tag, '*', '"old"', tag + ', "old"', 'Sun, 06 Nov 1994 08:49:37 GMT'].map(
        async (stale) => {
          const full = await get(stale)
          expect(full.status).toBe(200)
          expect(full.headers.has('content-range')).toBe(false)
          expect(await full.text()).toBe('abcdef')
        },
      ),
    )
    expect((await get('"old"', { 'if-match': '"old"' })).status).toBe(412)
    expect((await get('"old"', { 'if-none-match': tag })).status).toBe(304)
    expect((await get(tag, { 'if-none-match': tag })).status).toBe(304)
    expect((await get(tag, { 'if-match': 'W/' + tag })).status).toBe(412)
    const staleRange = await get('"old"', { range: 'bytes=100-' })
    expect(staleRange.status).toBe(200)
    expect(await staleRange.text()).toBe('abcdef')
  })

  it.each(['GET', 'HEAD'])(
    'evaluates upload dates after the corresponding ETag conditions on %s',
    async (method) => {
      const key = 'reports/today'
      const meta = await env.BUCKET.put(key, 'abcdef', {
        httpMetadata: { cacheControl: 'public, max-age=60', contentType: 'text/plain' },
      })
      const tag = meta.httpEtag
      const date = meta.uploaded.toUTCString()
      const earlier = new Date(meta.uploaded.getTime() - 1000).toUTCString()
      const read = (headers: Record<string, string>) =>
        call('/download/' + key, { method, headers })
      const cached = await read({ 'if-modified-since': date })
      expect(cached.status).toBe(304)
      expect(cached.headers.get('last-modified')).toBe(date)
      expect(cached.headers.get('etag')).toBe(tag)
      expect(cached.headers.get('cache-control')).toBe('public, max-age=60')
      expect(cached.body).toBeNull()
      const loaded = await read({ 'if-unmodified-since': date, 'if-modified-since': earlier })
      expect(loaded.status).toBe(200)
      expect(loaded.headers.get('last-modified')).toBe(date)
      expect(await loaded.text()).toBe(method === 'GET' ? 'abcdef' : '')
      const stale = await read({ 'if-unmodified-since': earlier, 'if-none-match': tag })
      expect(stale.status).toBe(412)
      expect(stale.headers.get('etag')).toBe(tag)
      expect(await stale.text()).toBe('')
      expect((await read({ 'if-match': tag, 'if-unmodified-since': earlier })).status).toBe(200)
      expect((await read({ 'if-none-match': '"old"', 'if-modified-since': date })).status).toBe(200)
      expect((await read({ 'if-match': tag, 'if-modified-since': date })).status).toBe(304)
      expect((await read({ 'if-modified-since': 'invalid' })).status).toBe(200)
      expect((await read({ 'if-modified-since': 'Wed, 31 Dec 1969 23:59:59 GMT' })).status).toBe(
        200,
      )
      expect((await read({ 'if-unmodified-since': 'Wed, 31 Dec 1969 23:59:58 GMT' })).status).toBe(
        412,
      )
      expect((await read({ 'if-modified-since': 'Fri, 31 Dec 9999 23:59:59 GMT' })).status).toBe(
        304,
      )
      expect((await read({ 'if-unmodified-since': 'Fri, 31 Dec 9999 23:59:59 GMT' })).status).toBe(
        200,
      )
      expect((await read({ 'if-unmodified-since': earlier, range: 'bytes=90-' })).status).toBe(412)
    },
  )

  it.each(['GET', 'HEAD'])('evaluates If-Match before If-None-Match on %s', async (method) => {
    const put = await call('/bucket/conditions', {
      method: 'PUT',
      body: 'ready',
      headers: { 'cache-control': 'max-age=60' },
    })
    const tag = put.headers.get('etag')
    if (!tag) throw new Error('Missing ETag')
    const read = (match: string, excluded: string) =>
      call('/download/conditions', {
        method,
        headers: { 'if-match': match, 'if-none-match': excluded },
      })
    const fresh = await read('"old", ' + tag, '"*"')
    expect(fresh.status).toBe(200)
    expect(await fresh.text()).toBe(method === 'HEAD' ? '' : 'ready')
    const changed = await read('W/' + tag, tag)
    expect(changed.status).toBe(412)
    expect(changed.headers.get('etag')).toBe(tag)
    expect(await changed.text()).toBe('')
    const cached = await read('*', '"x,y", W/' + tag)
    expect(cached.status).toBe(304)
    expect(cached.headers.get('etag')).toBe(tag)
    expect(cached.headers.get('cache-control')).toBe('max-age=60')
    expect(cached.body).toBeNull()
    expect((await read('invalid', tag)).status).toBe(400)
  })

  it('passes ETag lists to atomic R2 writes and never treats a quoted star as a wildcard', async () => {
    const path = '/bucket/conditional-write'
    const put = (condition: string, body: string) =>
      call(path, { method: 'PUT', body, headers: { 'if-match': condition } })
    const stored = await call(path, { method: 'PUT', body: 'initial' })
    const tag = stored.headers.get('etag')
    if (!tag) throw new Error('Missing ETag')
    expect((await put('"*"', 'wrong')).status).toBe(412)
    expect((await put('W/' + tag, 'weak')).status).toBe(412)
    expect((await put(tag + ', bad', 'invalid')).status).toBe(400)
    expect(await (await call(path)).text()).toBe('initial')
    expect((await put('"old", ' + tag, 'updated')).status).toBe(200)
    expect((await put('"old", ' + tag, 'stale')).status).toBe(412)
    expect(await (await call(path)).text()).toBe('updated')
  })

  it('streams the returned byte range and distinguishes conditional misses from failed conditions', async () => {
    const path = '/bucket/ranges.txt'
    const get = (headers: Record<string, string>) => call(path, { headers })
    expect((await get({ 'if-match': '"old"' })).status).toBe(404)
    const stored = await call(path, {
      method: 'PUT',
      body: '0123456789',
      headers: { 'content-type': 'text/plain' },
    })
    expect(stored.status).toBe(200)
    const etag = (await get({})).headers.get('etag')
    if (!etag) throw new Error('missing etag')
    const partial = await get({ range: 'bytes=2-5', 'if-match': etag })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('etag')).toBe(etag)
    expect(partial.headers.get('accept-ranges')).toBe('bytes')
    expect(partial.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(await partial.text()).toBe('2345')
    await Promise.all(
      ['bytes=7-', 'bytes=-3', 'bytes=7-99'].map(async (range) => {
        const suffix = await get({ range })
        expect(suffix.status).toBe(206)
        expect(suffix.headers.get('content-range')).toBe('bytes 7-9/10')
        expect(await suffix.text()).toBe('789')
      }),
    )
    await Promise.all(
      ['bytes=0-99', 'garbage', 'bytes=0-1,3-4'].map(async (range) => {
        const full = await get({ range })
        expect(full.status).toBe(200)
        expect(full.headers.has('content-range')).toBe(false)
        expect(await full.text()).toBe('0123456789')
      }),
    )
    const resumed = await get({ range: 'bytes=2-4', 'if-range': etag })
    expect(resumed.status).toBe(206)
    expect(await resumed.text()).toBe('234')
    const invalid = await get({ range: 'bytes=10-' })
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('content-range')).toBe('bytes */10')
    expect((await get({ range: 'bytes=10-15' })).status).toBe(416)
    const stale = await get({ 'if-match': '"old"' })
    expect(stale.status).toBe(412)
    expect(stale.headers.get('etag')).toBe(etag)
    const cached = await get({ 'if-none-match': etag })
    expect(cached.status).toBe(304)
    expect(cached.headers.get('etag')).toBe(etag)
    expect(await cached.text()).toBe('')
  })

  it('completes a multipart upload on local R2', async () => {
    // Cloudflare R2 enforces a 5 MiB minimum size for non-final multipart parts.
    const part1Size = 5 * 1024 * 1024
    const payload = new Uint8Array(part1Size + 12)
    payload.fill(65, 0, part1Size)
    payload.set(new TextEncoder().encode('::part-two!!'), part1Size)

    const mp = await call('/multipart/joined.txt', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    })
    const mpText = await mp.clone().text()
    if (mp.status !== 200) {
      throw new Error(`expected 200 from multipart upload, got ${mp.status}: ${mpText}`)
    }
    expect(mp.status).toBe(200)

    const got = await call('/objects/joined.txt')
    expect(got.status).toBe(200)
    const gotBytes = new Uint8Array(await got.arrayBuffer())
    expect(gotBytes.byteLength).toBe(payload.byteLength)
    expect(new TextDecoder().decode(gotBytes.slice(part1Size))).toBe('::part-two!!')
  })
})

it.each([false, true])(
  'streams a sized upload to local R2 without reading its body into Wasm (guarded=%s)',
  async (guarded) => {
    const payload = new TextEncoder().encode('緑茶'.repeat(guarded ? 1024 * 1024 : 32 * 1024))
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 5))
        controller.enqueue(payload.slice(5))
        controller.close()
      },
    })
    const headers = new Headers({
      'content-length': String(payload.byteLength),
      'content-type': 'text/plain',
    })
    if (guarded) headers.set('if-none-match', '*')
    const request = new Request('https://app/bucket/sized', { method: 'PUT', headers, body: input })
    const operations = vi.spyOn(Streams.prototype, 'run')
    try {
      const response = await bucketWorker.fetch(request, env)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ key: 'sized', size: payload.byteLength })
      expect(operations.mock.calls.map(([op]) => op)).toEqual(['stream.withLength'])
    } finally {
      operations.mockRestore()
    }
    const stored = await env.BUCKET.get('sized')
    expect(await stored?.arrayBuffer()).toEqual(payload.buffer)
    expect(stored?.httpMetadata?.contentType).toBe('text/plain')
    expect(input.locked).toBe(false)
  },
)

it.each(['/bucket/limited', '/objects/limited', '/bucket'])(
  'stops a buffered request over 5 MiB on %s',
  async (path) => {
    const cancel = vi.fn<() => void>()
    const input = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new Uint8Array(5 * 1024 * 1024))
          controller.enqueue(Uint8Array.of(1))
        },
        pull(controller) {
          controller.close()
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    const method = path === '/bucket' ? 'DELETE' : 'PUT'
    const req = new Request('https://app' + path, { method, body: input })
    const saved = await env.BUCKET.put('limited', 'original')
    const response = await (path.startsWith('/bucket') ? bucketWorker : worker).fetch(req, env)
    expect(response.status).toBe(413)
    expect(cancel).toHaveBeenCalledOnce()
    expect((await env.BUCKET.head('limited'))?.version).toBe(saved.version)
  },
)

it('stores an upload of unknown length up to 5 MiB without copying it into Wasm', async () => {
  const size = 5 * 1024 * 1024
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(size - 1))
      controller.enqueue(Uint8Array.of(73))
      controller.close()
    },
  })
  const request = new Request('https://app/bucket/limited', {
    method: 'PUT',
    headers: { 'if-none-match': '*' },
    body,
  })
  const operations = vi.spyOn(Streams.prototype, 'run')
  try {
    const response = await bucketWorker.fetch(request, env)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ key: 'limited', size })
    expect(operations.mock.calls.map(([op]) => op)).toEqual(['stream.part'])
  } finally {
    operations.mockRestore()
  }
  const tail = await call('/download/limited', { headers: { range: 'bytes=-1' } })
  expect(tail.status).toBe(206)
  expect(await tail.bytes()).toEqual(Uint8Array.of(73))
})

it('checks a declared empty upload before creating the object', async () => {
  const key = 'empty'
  const write = (body: string) =>
    bucketWorker.fetch(
      new Request(`https://app/bucket/${key}`, {
        method: 'PUT',
        headers: { 'content-length': '0' },
        body,
      }),
      env,
    )
  expect((await write('unexpected')).status).toBe(413)
  expect(await env.BUCKET.head(key)).toBeNull()
  expect((await write('')).status).toBe(200)
  expect(await (await env.BUCKET.get(key))?.text()).toBe('')
})

it.each(['Standard', 'InfrequentAccess'])(
  'keeps the bucket default and reports the returned %s class through Wasm',
  async (storageClass) => {
    const meta = {
      key: 'file',
      version: 'v1',
      size: 1,
      etag: 'a',
      httpEtag: '"a"',
      uploaded: new Date(0),
      storageClass,
    }
    const head = vi.fn<() => Promise<unknown>>().mockResolvedValue(meta)
    let stored: Uint8Array | undefined
    const put = vi.fn<
      (key: string, body: ReadableStream<Uint8Array>, options: unknown) => Promise<typeof meta>
    >(async (_key, body) => {
      stored = await new Response(body).bytes()
      return meta
    })
    const BUCKET = { head, put }
    const write = await bucketWorker.fetch(
      new Request('https://app/bucket/file', { method: 'PUT', body: Uint8Array.of(1) }),
      { BUCKET },
    )
    expect(put).toHaveBeenCalledExactlyOnceWith('file', expect.any(ReadableStream), {
      customMetadata: {},
    })
    expect(stored).toEqual(Uint8Array.of(1))
    expect(await write.json()).toMatchObject({ storage_class: storageClass })
    const read = await bucketWorker.fetch(new Request('https://app/bucket/file?metadata'), {
      BUCKET,
    })
    expect(await read.json()).toMatchObject({ storage_class: storageClass })
    expect(head).toHaveBeenCalledExactlyOnceWith('file')
  },
)

it('uses only metadata for HEAD and transfers cancellation to the original download stream', async () => {
  const meta = {
    key: 'audio',
    version: 'v1',
    size: 2,
    etag: 'abc',
    httpEtag: '"abc"',
    uploaded: new Date(0),
  }
  const cancel = vi.fn<() => void>()
  const pull = vi
    .fn<(c: ReadableStreamDefaultController<Uint8Array>) => void>()
    .mockImplementationOnce((c) => c.enqueue(Uint8Array.of(10)))
    .mockImplementation((c) => {
      c.enqueue(Uint8Array.of(11))
      c.close()
    })
  const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
  const head = vi.fn<() => Promise<unknown>>().mockResolvedValue(meta)
  const get = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ...meta, body })
  const request = (method: string) =>
    worker.fetch(new Request('https://app/download/audio', { method }), { BUCKET: { get, head } })
  const info = await request('HEAD')
  expect(info.status).toBe(200)
  expect(head).toHaveBeenCalledExactlyOnceWith('audio')
  expect(get).not.toHaveBeenCalled()
  const result = await request('GET')
  expect(get).toHaveBeenCalledOnce()
  expect(pull).not.toHaveBeenCalled()
  const reader = result.body?.getReader()
  expect((await reader?.read())?.value).toEqual(Uint8Array.of(10))
  await reader?.cancel()
  expect(cancel).toHaveBeenCalledOnce()
})

it.each([
  ['bytes=5-', 416],
  ['bytes=5-10', 416],
  ['bytes=8-', 304],
] as const)(
  'uses the original object size for an unsatisfied %s without a second read',
  async (range, status) => {
    const head = vi.fn<() => Promise<unknown>>()
    const pull = vi.fn<() => void>()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('already disconnected'))
    const get = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      key: 'part',
      version: 'v1',
      size: 5,
      etag: 'current',
      httpEtag: '"current"',
      uploaded: new Date(1999),
      body: new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
    })
    const headers = new Headers({ range })
    if (status === 304) headers.set('if-none-match', '"current"')
    const response = await worker.fetch(new Request('https://app/download/part', { headers }), {
      BUCKET: { get, head },
    })
    expect(response.status).toBe(status)
    expect(response.headers.get('content-range')).toBe(status === 416 ? 'bytes */5' : null)
    expect(get).toHaveBeenCalledOnce()
    expect(head).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  },
)

it('reads the current size when R2 rejects a range without returning metadata', async () => {
  const metadata = await env.BUCKET.put('part', 'abcdef')
  const get = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('out of bounds (10039)'))
  const head = vi.fn<() => Promise<unknown>>().mockResolvedValue(metadata)
  const headers = { range: 'bytes=6-' }
  const response = await worker.fetch(new Request('https://app/download/part', { headers }), {
    BUCKET: { get, head },
  })
  expect(response.status).toBe(416)
  expect(response.headers.get('content-range')).toBe('bytes */6')
  expect(get).toHaveBeenCalledOnce()
  expect(head).toHaveBeenCalledExactlyOnceWith('part')
})

it('drops a ranged body without pulling when its date condition fails after If-Range', async () => {
  const cancel = vi.fn<() => void>()
  const pull = vi.fn<() => void>()
  const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
  const get = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    key: 'part',
    version: 'v1',
    size: 6,
    etag: 'current',
    httpEtag: '"current"',
    uploaded: new Date(1999),
    range: { offset: 1, length: 2 },
    body,
  })
  const headers = {
    range: 'bytes=1-2',
    'if-range': '"current"',
    'if-modified-since': new Date(1000).toUTCString(),
  }
  const head = vi.fn<() => Promise<unknown>>()
  const response = await worker.fetch(new Request('https://app/download/part', { headers }), {
    BUCKET: { get, head },
  })
  expect(response.status).toBe(304)
  expect(response.headers.get('last-modified')).toBe(headers['if-modified-since'])
  expect(response.headers.has('content-range')).toBe(false)
  expect(head).not.toHaveBeenCalled()
  expect(response.body).toBeNull()
  expect(get).toHaveBeenCalledOnce()
  expect(pull).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledOnce()
})

it('cancels an unread download before returning a metadata error', async () => {
  const cancel = vi.fn<() => void>()
  const pull = vi.fn<() => void>()
  const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
  const get = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    key: 'bad',
    version: 'v1',
    size: 1,
    etag: 'a',
    httpEtag: '"a"',
    uploaded: new Date(0),
    httpMetadata: { contentType: 'text/plain', cacheControl: 'private\n' },
    body,
  })
  const head = vi.fn<() => Promise<unknown>>()
  const response = await worker.fetch(new Request('https://app/download/bad'), {
    BUCKET: { get, head },
  })
  expect(get).toHaveBeenCalledOnce()
  expect(head).not.toHaveBeenCalled()
  expect(response.status).toBe(500)
  expect(await response.text()).toContain('BadWire')
  expect(response.headers.has('cache-control')).toBe(false)
  expect(pull).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledOnce()
})

it('collects all R2 prefix pages across empty pages and rejects missing or cyclic cursors', async () => {
  const list = vi.fn<(options: unknown) => Promise<unknown>>()
  const bucket = { get: () => Promise.resolve(null), list }
  const request = () =>
    worker.fetch(new Request('https://app/objects?prefix=notes%2F'), { BUCKET: bucket })
  const objects = Array.from({ length: 128 }, (_, i) => ({ key: `notes/${i}-${'雪'.repeat(12)}` }))
  list
    .mockResolvedValueOnce({ objects: objects.slice(0, 48), truncated: true, cursor: 'a+/=' })
    .mockResolvedValueOnce({ objects: [], truncated: true, cursor: 'next' })
    .mockResolvedValueOnce({ objects: objects.slice(48), truncated: false })
  expect(await (await request()).text()).toBe(objects.map(({ key }) => key).join('\n'))
  expect(list.mock.contexts.every((target) => target === bucket)).toBe(true)
  expect(list.mock.calls).toEqual([
    [{ prefix: 'notes/' }],
    [{ prefix: 'notes/', cursor: 'a+/=' }],
    [{ prefix: 'notes/', cursor: 'next' }],
  ])
  list.mockResolvedValueOnce({ objects: [{ key: 'notes/a' }], truncated: true })
  expect((await request()).status).toBe(500)
  list.mockClear()
  list
    .mockResolvedValueOnce({ objects: [], truncated: true, cursor: 'a' })
    .mockResolvedValueOnce({ objects: [], truncated: true, cursor: 'b' })
    .mockResolvedValueOnce({ objects: [], truncated: true, cursor: 'a' })
  expect((await request()).status).toBe(500)
  expect(list).toHaveBeenCalledTimes(3)
})

function multipartTarget() {
  const uploadPart = vi.fn<R2MultipartUploadLike['uploadPart']>()
  const complete = vi.fn<R2MultipartUploadLike['complete']>()
  const abort = vi.fn<R2MultipartUploadLike['abort']>()
  const upload = { uploadId: 'upload', uploadPart, complete, abort }
  const BUCKET = {
    get: () => Promise.resolve(null),
    createMultipartUpload: () => Promise.resolve(upload),
    resumeMultipartUpload: () => upload,
  }
  return { BUCKET, uploadPart, complete, abort }
}

it('uploads consecutive 5 MiB streams without waiting for the last part', async () => {
  const { BUCKET, uploadPart, complete, abort } = multipartTarget()
  const size = 5 * 1024 * 1024
  const bytes = new Uint8Array(size * 2 + 3)
  bytes.set([1, 2, 3], size - 1)
  bytes.set([4, 5, 6], size * 2)
  const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, size))
      started.resolve(controller)
    },
  })
  const received: number[][] = []
  uploadPart.mockImplementation(async (partNumber, value) => {
    const part =
      value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer())
    received.push([partNumber, part.length, part[0], part[part.length - 1]])
    if (partNumber === 1) {
      const controller = await started.promise
      controller.enqueue(bytes.subarray(size))
      controller.close()
    }
    return { partNumber, etag: `part-${partNumber}` }
  })
  complete.mockResolvedValue({
    key: 'parts',
    size: bytes.byteLength,
    etag: 'joined',
  })
  const response = await worker.fetch(
    new Request('https://app/multipart/parts', { method: 'POST', body }),
    { BUCKET },
  )
  expect(response.status).toBe(200)
  expect(response.headers.get('etag')).toBe('"joined"')
  expect(received).toEqual([
    [1, size, 0, 1],
    [2, size, 2, 0],
    [3, 3, 4, 6],
  ])
  expect(uploadPart.mock.calls.every(([, part]) => part instanceof ReadableStream)).toBe(true)
  expect(complete).toHaveBeenCalledExactlyOnceWith([
    { partNumber: 1, etag: 'part-1' },
    { partNumber: 2, etag: 'part-2' },
    { partNumber: 3, etag: 'part-3' },
  ])
  expect(abort).not.toHaveBeenCalled()
})

it.each(['read', 'send'])('aborts a multipart %s failure and releases the input', async (stage) => {
  const { BUCKET, uploadPart, complete, abort } = multipartTarget()
  const cancel = vi.fn<() => void>()
  const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(5 * 1024 * 1024))
      started.resolve(controller)
    },
    cancel,
  })
  uploadPart.mockImplementation(async (partNumber, part) => {
    if (stage === 'send') throw new Error('No such upload')
    if (part instanceof ReadableStream) await part.pipeTo(new WritableStream())
    const controller = await started.promise
    controller.error(new Error('source failed'))
    return { partNumber, etag: 'saved' }
  })
  abort.mockRejectedValue(new Error('abort failed'))
  const response = await worker.fetch(
    new Request('https://app/multipart/failure', { method: 'POST', body }),
    { BUCKET },
  )
  expect(response.status).toBe(stage === 'read' ? 500 : 404)
  expect(uploadPart).toHaveBeenCalledOnce()
  expect(complete).not.toHaveBeenCalled()
  expect(abort).toHaveBeenCalledOnce()
  expect(cancel).toHaveBeenCalledTimes(stage === 'read' ? 0 : 1)
})

it('aborts a failed multipart completion and reports the original failure', async () => {
  const { BUCKET, uploadPart, complete, abort } = multipartTarget()
  uploadPart.mockImplementation((partNumber) =>
    Promise.resolve({ partNumber, etag: `part-${partNumber}` }),
  )
  complete.mockRejectedValue(new Error('precondition failed'))
  abort.mockRejectedValue(new Error('abort failed'))
  const req = new Request('https://app/multipart/failure', {
    method: 'POST',
    body: new Uint8Array(5 * 1024 * 1024 + 1),
  })
  const response = await worker.fetch(req, { BUCKET })
  expect(response.status).toBe(412)
  expect(await response.text()).toBe('precondition failed')
  expect(abort).toHaveBeenCalledOnce()
})

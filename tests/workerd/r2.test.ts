import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import type { R2MultipartUploadLike } from '../../js/r2.ts'
import worker from './worker.ts'

afterEach(reset)

const emptyPage = (cursor: string) => ({
  objects: [],
  delimitedPrefixes: [],
  truncated: true,
  cursor,
})

it('reads object names and grouped prefixes across R2 pages in Wasm', async () => {
  const keys = ['logs/a', 'logs/b/1', 'logs/b/2', 'logs/c', 'other/d']
  await Promise.all(keys.map((key) => env.BUCKET.put(key, key)))
  const response = await exports.default.fetch('https://app/r2/')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(['logs/a', 'logs/b/', 'logs/c'])
})

it('does not take the failure of an earlier D1 call for its own', async () => {
  const exec = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('D1_ERROR: no'))
  const response = await worker.fetch(new Request('https://app/failure-after-d1'), {
    BUCKET: { get: () => null },
    DB: { prepare: () => null, batch: () => null, exec },
  })
  expect(exec).toHaveBeenCalledOnce()
  expect(await response.text()).toBe('bucket.head unavailable')
})

it('resumes from an opaque cursor and stops without reading ahead', async () => {
  const list = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({
    objects: [],
    delimitedPrefixes: ['logs/next/'],
    truncated: true,
    cursor: 'more',
  })
  const response = await worker.fetch(new Request('https://app/r2/?first&cursor=a%2B%2F%3D'), {
    BUCKET: { head: () => null, list },
  })
  expect(await response.json()).toEqual(['logs/next/'])
  expect(list).toHaveBeenCalledExactlyOnceWith({
    prefix: 'logs/',
    delimiter: '/',
    limit: 1,
    include: [],
    cursor: 'a+/=',
  })
})

it.each([
  { cursor: undefined },
  { cursor: null },
  { cursor: '' },
  { cursor: 'abc+/=' },
  { cursor: 42 },
  { delimitedPrefixes: [1] },
  { truncated: 'true' },
])('rejects an invalid R2 continuation without reading ahead %#', async (invalid) => {
  const list = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValue({ ...emptyPage('next'), ...invalid })
  const response = await worker.fetch(new Request('https://app/r2/?first&cursor=abc%2B%2F%3D'), {
    BUCKET: { head: () => null, list },
  })
  expect(response.status).toBe(500)
  expect(await response.text()).toBe('invalid R2 reply')
  expect(list).toHaveBeenCalledOnce()
})

it('follows empty R2 pages and rejects a cycle back to the starting cursor', async () => {
  const list = vi
    .fn<(options: unknown) => Promise<unknown>>()
    .mockResolvedValueOnce(emptyPage('second'))
    .mockResolvedValueOnce(emptyPage('third'))
    .mockResolvedValueOnce(emptyPage('first'))
  const response = await worker.fetch(new Request('https://app/r2/?cursor=first'), {
    BUCKET: { head: () => null, list },
  })
  expect(response.status).toBe(500)
  expect(await response.text()).toBe('invalid R2 reply')
  expect(list.mock.calls).toEqual(
    ['first', 'second', 'third'].map((cursor) => [
      { prefix: 'logs/', delimiter: '/', limit: 1, include: [], cursor },
    ]),
  )
})

it('carries what R2 threw, and whether another try may work', async () => {
  const createMultipartUpload = vi
    .fn<() => Promise<never>>()
    .mockRejectedValue(Object.assign(new RangeError('slow down'), { retryable: true }))
  const response = await worker.fetch(new Request('https://app/r2/a', { method: 'POST' }), {
    BUCKET: { get: () => null, createMultipartUpload },
  })
  expect(response.status).toBe(500)
  const text = await response.text()
  expect(text).toContain('RangeError')
  expect(text).toContain('slow down')
  expect(text).toContain('retryable: true')
})

it('passes file content from a multipart form to R2 and preserves repeated fields', async () => {
  const data = new FormData()
  data.append('tag', '雪')
  const bytes = Uint8Array.of(0, 255, 13, 10, 42)
  data.append('upload', new Blob([bytes], { type: 'application/octet-stream' }), 'snack.bin')
  data.append('tag', 'a+b')
  const response = await exports.default.fetch('https://example.com/r2/attachment', {
    method: 'PATCH',
    body: data,
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual([
    { kind: 'text', value: '雪' },
    { kind: 'text', value: 'a+b' },
  ])
  const object = await env.BUCKET.get('attachment')
  expect(await object?.arrayBuffer()).toEqual(bytes.buffer)
  expect(object?.httpMetadata?.contentType).toBe('application/octet-stream')
  expect(object?.customMetadata).toEqual({ filename: 'snack.bin' })
})

it('streams a copy between buckets and checks the destination independently', async () => {
  const source = 'notes/latest'
  const key = 'snapshot'
  const archive = () =>
    exports.default.fetch(`https://app/r2/${key}?archive`, {
      method: 'PUT',
      headers: { 'x-copy-source': source },
    })
  expect((await archive()).status).toBe(404)
  expect(await env.ARCHIVE.head(key)).toBeNull()
  const bytes = 'a'.repeat(1024 * 1024) + '雪'
  const options = {
    httpMetadata: { contentType: 'text/plain', cacheControl: 'private' },
    customMetadata: { edition: '2' },
  }
  await env.BUCKET.put(source, bytes, options)
  await env.BUCKET.put(key, 'local')
  const saved = await archive()
  expect(saved.status).toBe(200)
  expect(await saved.json()).toMatchObject({ key, size: 1024 * 1024 + 3 })
  const stored = await env.ARCHIVE.get(key)
  expect(stored).toMatchObject(options)
  expect(await stored?.text()).toBe(bytes)
  expect(await (await env.BUCKET.get(key))?.text()).toBe('local')
  expect(await env.ARCHIVE.head(source)).toBeNull()
  await env.BUCKET.put(source, 'newer')
  expect((await archive()).status).toBe(412)
  expect(await (await env.ARCHIVE.get(key))?.text()).toBe(bytes)
})

it('forwards the original R2 body and cancels it when the archive declines the copy', async () => {
  const cancel = vi.fn<() => void>()
  const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
  const httpMetadata = { contentType: 'text/plain', cacheExpiry: new Date(2000) }
  const customMetadata = { language: 'ja' }
  const get = vi.fn<(key: string) => Promise<unknown>>().mockResolvedValue({
    key: 'draft',
    version: 'v1',
    size: 400,
    etag: 'source',
    httpEtag: '"source"',
    uploaded: new Date(1000),
    storageClass: 'InfrequentAccess',
    httpMetadata,
    customMetadata,
    body,
  })
  const put = vi
    .fn<(key: string, stream: ReadableStream<Uint8Array>, options: unknown) => Promise<null>>()
    .mockResolvedValue(null)
  const head = vi.fn<(key: string) => Promise<null>>()
  const response = await worker.fetch(
    new Request('https://app/r2/copy?archive', {
      method: 'PUT',
      headers: { 'x-copy-source': 'draft' },
    }),
    { BUCKET: { head, get }, ARCHIVE: { head, put } },
  )
  expect(response.status).toBe(412)
  expect(head).not.toHaveBeenCalled()
  expect(get).toHaveBeenCalledExactlyOnceWith('draft')
  expect(put).toHaveBeenCalledExactlyOnceWith('copy', body, {
    onlyIf: { etagDoesNotMatch: '*' },
    storageClass: 'InfrequentAccess',
    httpMetadata,
    customMetadata,
  })
  expect(put.mock.calls[0][1]).toBe(body)
  expect(cancel).toHaveBeenCalledOnce()
})

it('combines a streamed R2 object and a buffered final part in one upload', async () => {
  const source = 'x'.repeat(5 * 1024 * 1024)
  const suffix = '茶🍵'
  await env.BUCKET.put('prefix', source)
  const response = await exports.default.fetch('https://example.com/r2/combined', {
    method: 'PUT',
    headers: { 'x-copy-source': 'prefix' },
    body: suffix,
  })
  expect(await response.text()).toBe(
    String(source.length + new TextEncoder().encode(suffix).length),
  )
  expect(response.status).toBe(200)
  const object = await env.BUCKET.get('combined')
  expect(await object?.text()).toBe(source + suffix)
  expect(object?.httpMetadata).toMatchObject({ contentType: 'text/plain', cacheControl: 'private' })
  expect(object?.customMetadata).toEqual({ source: 'prefix' })
})

it('aborts a failed streamed upload once and preserves the original error', async () => {
  await env.BUCKET.put('prefix', 'source')
  const uploadPart = vi
    .fn<R2MultipartUploadLike['uploadPart']>()
    .mockRejectedValue(new Error('No such upload'))
  const abort = vi
    .fn<R2MultipartUploadLike['abort']>()
    .mockRejectedValue(new Error('cleanup failed'))
  const createMultipartUpload = vi
    .fn<(key: string, options: unknown) => Promise<{ uploadId: string }>>()
    .mockResolvedValue({ uploadId: 'interrupted' })
  const resumeMultipartUpload = vi.fn<
    (key: string, id: string) => Pick<R2MultipartUploadLike, 'uploadPart' | 'abort'>
  >(() => ({ uploadPart, abort }))
  const response = await worker.fetch(
    new Request('https://example.com/r2/combined', {
      method: 'PUT',
      headers: { 'x-copy-source': 'prefix' },
      body: 'suffix',
    }),
    {
      BUCKET: {
        head: (key: string) => env.BUCKET.head(key),
        get: () => env.BUCKET.get('prefix'),
        createMultipartUpload,
        resumeMultipartUpload,
      },
    },
  )
  expect(await response.text()).toContain('UploadNotFound')
  expect(response.status).toBe(500)
  expect(createMultipartUpload).toHaveBeenCalledExactlyOnceWith('combined', {
    httpMetadata: { contentType: 'text/plain', cacheControl: 'private' },
    customMetadata: { source: 'prefix' },
    storageClass: 'Standard',
  })
  expect(uploadPart).toHaveBeenCalledExactlyOnceWith(1, expect.any(ReadableStream))
  expect(abort).toHaveBeenCalledOnce()
  expect(resumeMultipartUpload.mock.calls).toEqual([
    ['combined', 'interrupted'],
    ['combined', 'interrupted'],
  ])
})

it('identifies an aborted upload by its original ID without publishing an object', async () => {
  const response = await exports.default.fetch('https://example.com/r2/cancelled.txt', {
    method: 'POST',
    body: 'uncommitted',
  })
  expect(response.status).toBe(204)
  expect(await env.BUCKET.head('cancelled.txt')).toBeNull()
})

it.each([
  ['', 'abcdef'],
  ['bytes=1-3', 'bcd'],
])('marks an R2 body used only after collection for range "%s"', async (range, expected) => {
  await env.BUCKET.put('note.txt', 'abcdef')
  const response = await exports.default.fetch('https://example.com/r2/note.txt', {
    headers: range ? { range } : {},
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('x-body-used')).toBe('false,true')
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode(expected))
})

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

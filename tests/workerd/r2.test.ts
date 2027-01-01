import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import type { R2MultipartUploadLike } from '../../js/r2.ts'
import worker from './worker.ts'

afterEach(reset)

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

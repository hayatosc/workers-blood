import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(`http://example.com${path}`, init)

describe('r2-objects Worker on real Cloudflare R2 (Vitest workerd)', () => {
  it('supports CRUD and ETag conditional PUT/GET on real R2', async () => {
    expect((await call('/health')).status).toBe(200)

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

  it('completes and aborts linear R2Multipart uploads on real R2', async () => {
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

    const aborted = await call('/multipart-abort/cancelled.txt', { method: 'POST' })
    expect(aborted.status).toBe(200)
    expect(await aborted.text()).toBe('aborted')
    expect(await env.BUCKET.head('cancelled.txt')).toBeNull()
  })
})

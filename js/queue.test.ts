import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  QUEUE_ABI_KIND_BATCH,
  QUEUE_ABI_KIND_RESULTS,
  QUEUE_ABI_MAGIC,
  QUEUE_DISP_ACK,
  QUEUE_DISP_RETRY,
  applyQueueDispositions,
  decodeQueueBatchForTest,
  decodeQueueResults,
  encodeQueueBatch,
} from './queue.ts'
import { decodeRequest, encodeRequest, encodeResponse, decodeResponse } from './abi.ts'

describe('WKQ1 queue wire protocol', () => {
  it('stays in sync with constants in pkg/workers/src/queue_abi.blood', () => {
    const src = readFileSync(new URL('../pkg/workers/src/queue_abi.blood', import.meta.url), 'utf8')
    const parseHex = (name: string): number => {
      const m = src.match(new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*0x([0-9A-Fa-f_]+)u\\d+`))
      if (!m) throw new Error(`missing ${name}`)
      return Number.parseInt(m[1].replaceAll('_', ''), 16)
    }
    const parseDec = (name: string): number => {
      const m = src.match(new RegExp(`pub const ${name}:\\s*u\\d+\\s*=\\s*(\\d+)u\\d+`))
      if (!m) throw new Error(`missing ${name}`)
      return Number.parseInt(m[1], 10)
    }
    expect(QUEUE_ABI_MAGIC).toBe(parseHex('QUEUE_ABI_MAGIC'))
    expect(QUEUE_ABI_KIND_BATCH).toBe(parseDec('QUEUE_ABI_KIND_BATCH'))
    expect(QUEUE_ABI_KIND_RESULTS).toBe(parseDec('QUEUE_ABI_KIND_RESULTS'))
    expect(QUEUE_DISP_ACK).toBe(parseDec('QUEUE_DISP_ACK'))
    expect(QUEUE_DISP_RETRY).toBe(parseDec('QUEUE_DISP_RETRY'))
  })

  it('encodes queue batches with string, JSON, and binary payloads', () => {
    const encoded = encodeQueueBatch({
      queue: 'jobs',
      messages: [
        { id: '1', timestamp: new Date(1700000000123), attempts: 1, body: 'text-job' },
        { id: '2', timestamp: 1700000000456, attempts: 2, body: { task: 'email' } },
        { id: '3', timestamp: 0, attempts: 3, body: new Uint8Array([1, 2, 3]) },
      ],
    })
    const decoded = decodeQueueBatchForTest(encoded)
    expect(decoded.queue).toBe('jobs')
    expect(decoded.messages).toHaveLength(3)
    expect(new TextDecoder().decode(decoded.messages[0].body)).toBe('text-job')
    expect(decoded.messages[0].timestampMs).toBe(1700000000123)
    expect(JSON.parse(new TextDecoder().decode(decoded.messages[1].body))).toEqual({
      task: 'email',
    })
    expect(Array.from(decoded.messages[2].body)).toEqual([1, 2, 3])
  })

  it('decodes dispositions and applies ack/retry to batch messages', () => {
    const buf = new Uint8Array(4 + 1 + 4 + 2 * (1 + 8))
    const view = new DataView(buf.buffer)
    view.setUint32(0, QUEUE_ABI_MAGIC, true)
    view.setUint8(4, QUEUE_ABI_KIND_RESULTS)
    view.setUint32(5, 2, true)
    view.setUint8(9, QUEUE_DISP_ACK)
    view.setBigUint64(10, 0n, true)
    view.setUint8(18, QUEUE_DISP_RETRY)
    view.setBigUint64(19, 15n, true)

    const dispositions = decodeQueueResults(buf)
    expect(dispositions).toEqual([{ kind: 'ack' }, { kind: 'retry', delaySeconds: 15 }])

    const calls: unknown[] = []
    applyQueueDispositions(
      {
        messages: [
          { id: '0', ack: () => calls.push('ack-0'), retry: () => calls.push('retry-0') },
          {
            id: '1',
            ack: () => calls.push('ack-1'),
            retry: (opts) => calls.push(['retry-1', opts]),
          },
        ],
      },
      dispositions,
    )
    expect(calls).toEqual(['ack-0', ['retry-1', { delaySeconds: 15 }]])
  })

  it('round-trips decodeRequest and encodeResponse for outbound fetch', async () => {
    const req = new Request('https://api.example.com/echo?x=1', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'ping',
    })
    const reqWire = await encodeRequest(req)
    const reconstructed = decodeRequest(reqWire)
    expect(reconstructed.method).toBe('POST')
    expect(reconstructed.url).toBe('https://api.example.com/echo?x=1')
    expect(await reconstructed.text()).toBe('ping')

    const resp = new Response('pong', { status: 201, headers: { 'x-upstream': 'yes' } })
    const respWire = await encodeResponse(resp)
    const decodedResp = decodeResponse(respWire)
    expect(decodedResp.status).toBe(201)
    expect(decodedResp.headers.get('x-upstream')).toBe('yes')
    expect(await decodedResp.text()).toBe('pong')
  })
})

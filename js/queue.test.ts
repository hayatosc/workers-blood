import { readFileSync } from 'node:fs'
import { Invocation, json, MissingBinding } from './invocation.ts'
import { describe, expect, it, vi } from 'vitest'
import {
  QUEUE_ABI_KIND_BATCH,
  QUEUE_ABI_KIND_RESULTS,
  QUEUE_ABI_MAGIC,
  QUEUE_BATCH_MAX_BYTES,
  QUEUE_BATCH_MAX_MESSAGES,
  QUEUE_DISP_ACK,
  QUEUE_DISP_RETRY,
  QUEUE_DISP_RETRY_DEFAULT,
  QUEUE_MAX_DELAY_SEC,
  QUEUE_MESSAGE_MAX_BYTES,
  applyQueueDispositions,
  decodeQueueBatchForTest,
  decodeQueueResults,
  encodeQueueBatch,
  prepareQueueBatch,
  type QueueBatchLike,
  runQueueCall,
} from './queue.ts'
import { decodeRequest, encodeRequest, encodeResponse, decodeResponse } from './abi.ts'

describe('WKQ1 queue wire protocol', () => {
  it('stays in sync with constants in pkg/workers/src/queue_abi.blood', () => {
    const src = ['queue_abi', 'queue']
      .map((name) =>
        readFileSync(new URL(`../pkg/workers/src/${name}.blood`, import.meta.url), 'utf8'),
      )
      .join('\n')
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
    expect(QUEUE_DISP_RETRY_DEFAULT).toBe(parseDec('QUEUE_DISP_RETRY_DEFAULT'))
    expect(QUEUE_MAX_DELAY_SEC).toBe(parseDec('QUEUE_MAX_DELAY_SEC'))
    expect(QUEUE_BATCH_MAX_MESSAGES).toBe(parseDec('QUEUE_BATCH_MAX_MESSAGES'))
    expect(QUEUE_MESSAGE_MAX_BYTES).toBe(parseDec('QUEUE_MESSAGE_MAX_BYTES'))
    expect(QUEUE_BATCH_MAX_BYTES).toBe(parseDec('QUEUE_BATCH_MAX_BYTES'))
  })

  it('bounds WKQ1 batches and dispositions at 100 before reading any oversized payload', () => {
    const messages = Array.from({ length: 100 }, (_, i) => ({ id: String(i) }))
    expect(decodeQueueBatchForTest(encodeQueueBatch({ messages })).messages).toHaveLength(100)
    const read = vi.fn<() => string>().mockReturnValue('extra')
    messages.push({
      get id() {
        return read()
      },
    })
    for (const referencesOnly of [true, false]) {
      expect(() => encodeQueueBatch({ messages }, referencesOnly)).toThrow(
        'invalid queue batch size',
      )
    }
    expect(read).not.toHaveBeenCalled()
    const frame = new Uint8Array(9 + 9 * 100)
    const view = new DataView(frame.buffer)
    view.setUint32(0, QUEUE_ABI_MAGIC, true)
    view.setUint8(4, QUEUE_ABI_KIND_RESULTS)
    view.setUint32(5, 100, true)
    expect(decodeQueueResults(frame)).toHaveLength(100)
    for (const count of [101, 0xffffffff]) {
      view.setUint32(5, count, true)
      expect(() => decodeQueueResults(frame)).toThrow('invalid queue result count')
    }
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

  it.each([false, true])('requires distinct message IDs with referencesOnly=%s', (byRef) => {
    expect(() => encodeQueueBatch({ messages: [{ id: '' }] }, byRef)).toThrow(/message ID/u)
    expect(() => encodeQueueBatch({ messages: [{ id: 'a' }, { id: 'a' }] }, byRef)).toThrow(
      /message ID/u,
    )
    const messages = [
      { id: 'a' },
      { id: 'A', timestamp: Number.MAX_SAFE_INTEGER, attempts: 0xffffffff },
    ]
    const decoded = decodeQueueBatchForTest(encodeQueueBatch({ messages }, byRef))
    expect(decoded.messages[0]).toMatchObject({ id: 'a', timestampMs: 0, attempts: 1 })
    expect(decoded.messages[1]).toMatchObject({
      id: 'A',
      timestampMs: Number.MAX_SAFE_INTEGER,
      attempts: 0xffffffff,
    })
  })

  it.each([0, -1, 1.5, 0x100000000, Number.NaN])(
    'rejects unrepresentable attempts %s',
    (attempts) => {
      expect(() => encodeQueueBatch({ messages: [{ id: 'a', attempts }] })).toThrow(/attempts/u)
    },
  )

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, new Date(Number.NaN)])(
    'rejects unrepresentable queue timestamp %s',
    (timestamp) => {
      expect(() => encodeQueueBatch({ messages: [{ id: 'a', timestamp }] })).toThrow(/timestamp/u)
    },
  )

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

  it('distinguishes inherited retry delays from explicit zero in the same batch', () => {
    const retry = vi.fn<(options?: { delaySeconds?: number }) => void>()
    const ack = vi.fn<() => void>()
    const wire = new Uint8Array(27)
    const view = new DataView(wire.buffer)
    view.setUint32(0, QUEUE_ABI_MAGIC, true)
    view.setUint8(4, QUEUE_ABI_KIND_RESULTS)
    view.setUint32(5, 2, true)
    view.setUint8(9, QUEUE_DISP_RETRY_DEFAULT)
    view.setUint8(18, QUEUE_DISP_RETRY)
    const messages = ['a', 'b'].map((id) => ({ id, ack, retry }))
    applyQueueDispositions({ messages }, decodeQueueResults(wire))
    expect(ack).not.toHaveBeenCalled()
    expect(retry.mock.calls).toEqual([[], [{ delaySeconds: 0 }]])
  })

  it('rejects invalid acknowledgement and retry delays before applying any decision', () => {
    const wire = new Uint8Array(18)
    const view = new DataView(wire.buffer)
    view.setUint32(0, QUEUE_ABI_MAGIC, true)
    view.setUint8(4, QUEUE_ABI_KIND_RESULTS)
    view.setUint32(5, 1, true)
    view.setUint8(9, QUEUE_DISP_RETRY)
    view.setBigUint64(10, 86400n, true)
    expect(decodeQueueResults(wire)).toEqual([{ kind: 'retry', delaySeconds: 86400 }])
    view.setBigUint64(10, 86401n, true)
    expect(() => decodeQueueResults(wire)).toThrow('invalid queue delay')
    view.setUint8(9, QUEUE_DISP_ACK)
    view.setBigUint64(10, 1n, true)
    expect(() => decodeQueueResults(wire)).toThrow('invalid queue delay')
    view.setUint8(9, QUEUE_DISP_RETRY_DEFAULT)
    expect(() => decodeQueueResults(wire)).toThrow('invalid queue delay')

    const ack = vi.fn<() => void>()
    const retry = vi.fn<() => void>()
    const messages = ['a', 'b'].map((id) => ({ id, ack, retry }))
    for (const delaySeconds of [-1, 0.5, 86401, Number.NaN]) {
      expect(() =>
        applyQueueDispositions({ messages }, [{ kind: 'ack' }, { kind: 'retry', delaySeconds }]),
      ).toThrow('invalid queue delay')
    }
    expect(ack).not.toHaveBeenCalled()
    expect(retry).not.toHaveBeenCalled()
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

const deliveryFor = (batch: QueueBatchLike) => prepareQueueBatch(batch, true).delivery

describe('runQueueCall', () => {
  const empty = new Uint8Array()
  const encoder = new TextEncoder()

  it('rejects unsafe JSON before a send or any part of a mixed batch is submitted', async () => {
    const send = vi.fn<() => Promise<void>>()
    const sendBatch = vi.fn<() => Promise<void>>()
    const ctx = new Invocation({ JOBS: { send, sendBatch } })
    await Promise.all(
      ['9007199254740993', '-9007199254740993', '1e999'].map(async (value) => {
        const body = encoder.encode(`{"ids":[${value}]}`)
        const message = { content_type: 'json', size: body.length }
        const args = { binding: 'JOBS', messages: [message] }
        await expect(runQueueCall('queue.send', args, body, ctx)).rejects.toThrow(TypeError)
        const batch = { binding: 'JOBS', messages: [{ content_type: 'text', size: 1 }, message] }
        await expect(
          runQueueCall('queue.sendBatch', batch, Uint8Array.of(65, ...body), ctx),
        ).rejects.toThrow(TypeError)
      }),
    )
    expect(send).not.toHaveBeenCalled()
    expect(sendBatch).not.toHaveBeenCalled()
    const value = { ids: [Number.MAX_SAFE_INTEGER, '9007199254740993'] }
    const body = json(value)
    const messages = [{ content_type: 'json', size: body.length }]
    await runQueueCall('queue.send', { binding: 'JOBS', messages }, body, ctx)
    expect(send).toHaveBeenCalledExactlyOnceWith(value, { contentType: 'json' })
  })

  it('rejects lossy JSON projections while allowing original objects through V8 handles', async () => {
    const values = [
      NaN,
      Infinity,
      2 ** 53,
      undefined,
      1n,
      new Map(),
      new Date(),
      new Uint8Array([1]),
    ]
    await Promise.all(
      values.map(async (value) => {
        const body = { nested: [value] }
        const ctx = new Invocation({})
        const { bytes, delivery } = prepareQueueBatch(
          {
            messages: [{ id: 'item', body, ack: vi.fn<() => void>(), retry: vi.fn<() => void>() }],
          },
          true,
        )
        ctx.queue = delivery
        expect(() => encodeQueueBatch(delivery.batch)).toThrow(TypeError)
        await expect(runQueueCall('queue.jsonBody', { id: 'item' }, empty, ctx)).rejects.toThrow(
          TypeError,
        )
        const batch = decodeQueueBatchForTest(bytes)
        expect(batch.messages[0].body).toEqual(empty)
        expect(await runQueueCall('queue.v8Body', { id: 'item' }, empty, ctx)).toEqual(
          json({ id: 1 }),
        )
        expect(ctx.value(1)).toBe(body)
      }),
    )
  })

  it('sends typed singles without stringifying JSON or copying V8 objects', async () => {
    const send = vi
      .fn<(value: unknown, options: unknown) => Promise<void>>()
      .mockResolvedValue(undefined)
    const ctx = new Invocation({ JOBS: { send } })
    const original = new Map([['counter', 3n]])
    const data = [
      ['text', encoder.encode('\ufeffこんにちは'), '\ufeffこんにちは'],
      ['bytes', new Uint8Array([255, 0]), new Uint8Array([255, 0])],
      ['json', json({ flag: false }), { flag: false }],
      ['v8', json(ctx.save(original)), original],
    ] as const
    await Promise.all(
      data.map(async ([contentType, body, expected]) => {
        const messages = [{ content_type: contentType, size: body.length, delay_sec: 4 }]
        await runQueueCall('queue.send', { binding: 'JOBS', messages }, body, ctx)
        expect(send).toHaveBeenCalledWith(expected, { contentType, delaySeconds: 4 })
      }),
    )
    expect(send.mock.calls[3][0]).toBe(original)
  })

  it('sends one mixed batch with item overrides, including zero and inherited delay', async () => {
    const sendBatch = vi.fn<(messages: unknown[], options: unknown) => Promise<void>>()
    const ctx = new Invocation({ JOBS: { sendBatch } })
    const messages = [
      { content_type: 'text', size: 2, delay_sec: null },
      { content_type: 'bytes', size: 2, delay_sec: 0 },
      { content_type: 'json', size: 4, delay_sec: 5 },
    ]
    const body = Buffer.from([...encoder.encode('é'), 0, 255, ...json(null)])
    const pending = runQueueCall(
      'queue.sendBatch',
      { binding: 'JOBS', messages, delay_sec: 86400 },
      body,
      ctx,
    )
    body.fill(0)
    await pending
    expect(sendBatch).toHaveBeenCalledExactlyOnceWith(
      [
        { body: 'é', contentType: 'text' },
        { body: new Uint8Array([0, 255]), contentType: 'bytes', delaySeconds: 0 },
        { body: null, contentType: 'json', delaySeconds: 5 },
      ],
      { delaySeconds: 86400 },
    )
  })

  it('rejects invalid calls before submitting partial batches and propagates send failures', async () => {
    const sendBatch = vi
      .fn<(messages: unknown[], options: unknown) => Promise<void>>()
      .mockRejectedValue(new Error('send rejected'))
    const ctx = new Invocation({ JOBS: { sendBatch } })
    const item = { content_type: 'text', size: 0 }
    await expect(runQueueCall('queue.send', { binding: 'missing' }, empty, ctx)).rejects.toThrow(
      MissingBinding,
    )
    await Promise.all(
      [{ size: 1 }, { delay_sec: 86401 }, { content_type: 'other' }, { content_type: 'json' }].map(
        async (invalid) => {
          const messages = [item, { ...item, ...invalid }]
          await expect(
            runQueueCall('queue.sendBatch', { binding: 'JOBS', messages }, empty, ctx),
          ).rejects.toThrow(/queue|JSON/iu)
        },
      ),
    )
    expect(sendBatch).not.toHaveBeenCalled()
    await expect(
      runQueueCall('queue.sendBatch', { binding: 'JOBS', messages: [item] }, empty, ctx),
    ).rejects.toThrow('send rejected')
  })

  it('enforces message and batch byte limits without charging V8 handles as payloads', async () => {
    const send = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const sendBatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const ctx = new Invocation({ JOBS: { send, sendBatch } })
    const large = { content_type: 'bytes', size: 128000 }
    const oversized = { ...large, size: 128001 }
    await expect(
      runQueueCall(
        'queue.send',
        { binding: 'JOBS', messages: [oversized] },
        new Uint8Array(128001),
        ctx,
      ),
    ).rejects.toThrow('invalid queue message size')
    const call = (messages: unknown[], body: Uint8Array) =>
      runQueueCall('queue.sendBatch', { binding: 'JOBS', messages }, body, ctx)
    await expect(call([large, oversized], new Uint8Array(256001))).rejects.toThrow(
      'invalid queue message size',
    )
    const small = { content_type: 'text', size: 1 }
    await expect(call([large, small, large], new Uint8Array(256001))).rejects.toThrow(
      'queue batch too large',
    )
    expect(send).not.toHaveBeenCalled()
    expect(sendBatch).not.toHaveBeenCalled()
    const handle = json(ctx.save(new Map([['data', 42n]])))
    const body = new Uint8Array(256000 + handle.length)
    body.set(handle, 128000)
    await call([large, { content_type: 'v8', size: handle.length }, large], body)
    expect(sendBatch).toHaveBeenCalledOnce()
  })

  it('indexes IDs once for out-of-order body reads and dispositions across a full batch', async () => {
    const ctx = new Invocation({})
    const idRead = vi.fn<(id: string) => string>((id) => id)
    const ids = Array.from({ length: QUEUE_BATCH_MAX_MESSAGES }, (_, i) => `id-${i}`)
    const messages = ids.map((id) => ({
      get id() {
        return idRead(id)
      },
      body: { id },
      ack: vi.fn<() => void>(),
      retry: vi.fn<() => void>(),
    }))
    const { bytes, delivery } = prepareQueueBatch({ messages }, true)
    ctx.queue = delivery
    expect(decodeQueueBatchForTest(bytes).messages.map((item) => item.id)).toEqual(ids)
    const reversed = ids.toReversed()
    const rows = await Promise.all(
      reversed.map((id) => runQueueCall('queue.jsonBody', { id }, empty, ctx)),
    )
    expect(rows).toEqual(reversed.map((id) => json({ id })))
    await Promise.all(ids.map((id) => runQueueCall('queue.implicit', { id }, empty, ctx)))
    expect(delivery.disposed).toEqual(new Set(ids))
    expect(idRead).toHaveBeenCalledTimes(ids.length)
  })

  it('projects a deferred body exactly as WKQ1 does for an inline delivery', async () => {
    const bodies = [
      '\ufeff茶\0',
      '',
      'null',
      null,
      false,
      0,
      undefined,
      new Uint8Array([0, 255]).buffer,
      new Uint8ClampedArray([1, 254, 123, 4]).subarray(1, 3),
      { task: 'publish', count: 42 },
      [1, null, 'test'],
    ]
    const messages = bodies.map((body, index) => ({
      id: String(index),
      body,
      ack: vi.fn<() => void>(),
      retry: vi.fn<() => void>(),
    }))
    const ctx = new Invocation({})
    ctx.queue = deliveryFor({ messages })
    const inline = decodeQueueBatchForTest(encodeQueueBatch({ messages }))
    const payloads = await Promise.all(
      messages.map(({ id }) => runQueueCall('queue.body', { id }, empty, ctx)),
    )
    expect(payloads).toEqual(inline.messages.map(({ body }) => body))
  })

  it('checks original types, not the WKQ1 projection, and preserves byte view offsets', async () => {
    const ctx = new Invocation({})
    const bodies = [
      'hello',
      new Uint8ClampedArray([88, 0, 255, 99]).subarray(1, 3),
      { task: 'hello' },
      new Uint8Array([255]).buffer,
    ]
    ctx.queue = deliveryFor({
      messages: bodies.map((body, i) => ({
        id: String(i),
        body,
        ack: vi.fn<() => void>(),
        retry: vi.fn<() => void>(),
      })),
    })
    const get = (op: string, id: string) => runQueueCall(op, { id }, empty, ctx)
    expect(await get('queue.stringBody', '0')).toEqual(json('hello'))
    expect(await get('queue.bytesBody', '1')).toEqual(Uint8Array.of(0, 255))
    expect(await get('queue.jsonBody', '2')).toEqual(json(bodies[2]))
    expect(await get('queue.bytesBody', '3')).toEqual(Uint8Array.of(255))
    await expect(get('queue.stringBody', '1')).rejects.toThrow('not a string')
    await expect(get('queue.bytesBody', '0')).rejects.toThrow('not bytes')
    await expect(get('queue.v8Body', 'missing')).rejects.toThrow('unknown queue message')
  })

  it('keeps cycles out of WKQ1 only for opt-in consumers and scopes references to one invocation', async () => {
    const body: unknown[] = []
    body.push(body)
    const ctx = new Invocation({})
    const { bytes, delivery } = prepareQueueBatch(
      {
        messages: [
          { id: 'cycle', body, attempts: 4, ack: vi.fn<() => void>(), retry: vi.fn<() => void>() },
        ],
      },
      true,
    )
    ctx.queue = delivery
    expect(() => encodeQueueBatch(delivery.batch)).toThrow(TypeError)
    const decoded = decodeQueueBatchForTest(bytes)
    expect(decoded.messages[0]).toEqual({ id: 'cycle', attempts: 4, timestampMs: 0, body: empty })
    await expect(runQueueCall('queue.body', { id: 'cycle' }, empty, ctx)).rejects.toThrow(TypeError)
    const ref = await runQueueCall('queue.v8Body', { id: 'cycle' }, empty, ctx)
    expect(ref).toEqual(json({ id: 1 }))
    expect(ctx.value(1)).toBe(body)
    const other = new Invocation({ JOBS: { send: vi.fn<() => void>() } })
    const messages = [{ content_type: 'v8', size: ref.length }]
    await expect(
      runQueueCall('queue.send', { binding: 'JOBS', messages }, ref, other),
    ).rejects.toThrow('Unknown value')
  })

  it('checks producer bindings without sending', async () => {
    const send = vi.fn<() => void>()
    const sendBatch = vi.fn<() => void>()
    const ctx = new Invocation({ JOBS: { send, sendBatch }, BAD: { send } })
    expect(await runQueueCall('queue.open', { binding: 'JOBS' }, empty, ctx)).toEqual(json(true))
    await expect(runQueueCall('queue.open', { binding: 'BAD' }, empty, ctx)).rejects.toThrow(
      'invalid queue binding',
    )
    expect(send).not.toHaveBeenCalled()
    expect(sendBatch).not.toHaveBeenCalled()
  })

  it.each(['queue.sendWithMetrics', 'queue.sendBatchWithMetrics'])(
    'reads only the receipt of %s and does not resubmit on unavailable metrics',
    async (op) => {
      const snapshot = { backlogCount: 4, backlogBytes: 12, oldestMessageTimestamp: new Date(1234) }
      const send = vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce({ metadata: { metrics: snapshot } })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ metadata: { metrics: { ...snapshot, backlogBytes: -1 } } })
        .mockRejectedValueOnce(new Error('queue full'))
      const metrics = vi.fn<() => Promise<unknown>>()
      const ctx = new Invocation({ JOBS: { send, sendBatch: send, metrics } })
      const args = { binding: 'JOBS', messages: [{ content_type: 'bytes', size: 1 }] }
      const submit = () => runQueueCall(op, args, Uint8Array.of(7), ctx)
      expect(await submit()).toEqual(
        json({ backlog_count: 4, backlog_bytes: 12, oldest_message_timestamp_ms: 1234 }),
      )
      expect(await submit()).toEqual(json(null))
      expect(await submit()).toEqual(json(null))
      await expect(submit()).rejects.toThrow('queue full')
      expect(send).toHaveBeenCalledTimes(4)
      expect(metrics).not.toHaveBeenCalled()
    },
  )

  it('keeps queue metrics distinct from a missing binding and accepts Date or epoch milliseconds', async () => {
    const snapshot = { backlogCount: 2, backlogBytes: 90, oldestMessageTimestamp: 1234 }
    const ctx = new Invocation({ JOBS: { metrics: () => Promise.resolve(snapshot) } })
    ctx.queue = deliveryFor({
      messages: [],
      metadata: { metrics: { ...snapshot, oldestMessageTimestamp: new Date(1234) } },
    })
    const expected = json({
      backlog_count: 2,
      backlog_bytes: 90,
      oldest_message_timestamp_ms: 1234,
    })
    expect(await runQueueCall('queue.metrics', { binding: 'JOBS' }, empty, ctx)).toEqual(expected)
    expect(await runQueueCall('queue.batchMetrics', {}, empty, ctx)).toEqual(expected)
    ctx.queue.batch.metadata = { metrics: { backlogCount: 0, backlogBytes: 0 } }
    expect(await runQueueCall('queue.batchMetrics', {}, empty, ctx)).toEqual(
      json({ backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: null }),
    )
    ctx.queue.batch.metadata = { metrics: { ...snapshot, backlogCount: -1 } }
    await expect(runQueueCall('queue.batchMetrics', {}, empty, ctx)).rejects.toThrow(
      'Invalid queue metric',
    )
    await expect(runQueueCall('queue.metrics', { binding: 'missing' }, empty, ctx)).rejects.toThrow(
      MissingBinding,
    )
  })

  it('checks the native sendBatch item limit before submitting', async () => {
    const sendBatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const ctx = new Invocation({ JOBS: { sendBatch } })
    const send = (n: number) =>
      runQueueCall(
        'queue.sendBatch',
        {
          binding: 'JOBS',
          messages: Array.from({ length: n }, () => ({ content_type: 'text', size: 0 })),
        },
        empty,
        ctx,
      )
    await expect(send(0)).rejects.toThrow('invalid queue batch size')
    await expect(send(101)).rejects.toThrow('invalid queue batch size')
    expect(sendBatch).not.toHaveBeenCalled()
    await send(100)
    expect(sendBatch).toHaveBeenCalledOnce()
  })

  it('records an implicit choice once without issuing any native disposition', async () => {
    const ctx = new Invocation({})
    const ack = vi.fn<() => void>()
    const retry = vi.fn<() => void>()
    ctx.queue = deliveryFor({ messages: [{ id: 'deferred', ack, retry }] })
    const args = { id: 'deferred' }
    await runQueueCall('queue.implicit', args, empty, ctx)
    expect(ctx.queue.disposed).toEqual(new Set(['deferred']))
    await expect(runQueueCall('queue.implicit', args, empty, ctx)).rejects.toThrow(
      'already handled',
    )
    await expect(runQueueCall('queue.dispose', args, empty, ctx)).rejects.toThrow('already handled')
    expect(ack).not.toHaveBeenCalled()
    expect(retry).not.toHaveBeenCalled()
  })

  const actions = ['queue.ackAll', 'queue.retryAll']
  it.each(actions.flatMap((first) => actions.map((second) => [first, second])))(
    '%s then %s commits only the first batch disposition',
    async (first, second) => {
      const ctx = new Invocation({})
      const calls: string[] = []
      ctx.queue = deliveryFor({
        messages: [],
        ackAll: () => calls.push('queue.ackAll'),
        retryAll: () => calls.push('queue.retryAll'),
      })
      const finish = (op: string) => runQueueCall(op, {}, empty, ctx)
      await finish(first)
      await expect(finish(second)).rejects.toThrow('already handled')
      expect(calls).toEqual([first])
      expect(ctx.queue.handled).toBe(true)
    },
  )

  it('reserves the disposition during native calls, permitting retry only on failure', async () => {
    const ctx = new Invocation({})
    const ack = () => runQueueCall('queue.ackAll', {}, empty, ctx)
    await expect(ack()).rejects.toThrow('no active queue')
    const retryAll = vi.fn<(options?: { delaySeconds?: number }) => void>()
    let nested: Promise<Uint8Array> | undefined
    ctx.queue = deliveryFor({
      messages: [],
      retryAll,
      ackAll() {
        nested = runQueueCall('queue.retryAll', {}, empty, ctx)
        throw new Error('native failure')
      },
    })
    await expect(ack()).rejects.toThrow('native failure')
    await expect(nested).rejects.toThrow('already handled')
    await expect(runQueueCall('queue.retryAll', { delay_sec: -1 }, empty, ctx)).rejects.toThrow(
      'invalid queue delay',
    )
    expect(ctx.queue.handled).toBe(false)
    await runQueueCall('queue.retryAll', {}, empty, ctx)
    expect(ctx.queue.handled).toBe(true)
    expect(retryAll).toHaveBeenCalledExactlyOnceWith(undefined)
  })
})

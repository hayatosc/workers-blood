import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  ANALYTICS_MAX_COLUMNS,
  ANALYTICS_MAX_INDEX_BYTES,
  ANALYTICS_MAX_BLOB_BYTES,
  ANALYTICS_MAX_WRITES,
  PIPELINE_MAX_BYTES,
  runAnalyticsCall,
  sendPipeline,
} from './analytics.ts'
import { Invocation, json, MissingBinding } from './invocation.ts'

describe('Basin Pipelines', () => {
  it('submits one ordered batch and waits for confirmation', async () => {
    const gate = Promise.withResolvers<void>()
    const send = vi.fn<() => Promise<void>>().mockReturnValue(gate.promise)
    const ctx = new Invocation({ EVENTS: { send } })
    const records = [
      { item: 'tea', counts: [1, 2] },
      { item: '茶', note: null },
    ]
    const result = sendPipeline(ctx, 'EVENTS', json(records))
    expect(send).toHaveBeenCalledExactlyOnceWith(records)
    expect(await Promise.race([result, Promise.resolve('pending')])).toBe('pending')
    gate.resolve()
    expect(await result).toEqual(new Uint8Array())
  })

  it('validates all records before sending and skips empty batches', async () => {
    const send = vi.fn<() => Promise<void>>()
    const ctx = new Invocation({ EVENTS: { send } })
    await sendPipeline(ctx, 'EVENTS', json([]))
    await Promise.all(
      [{}, [null], ['bad'], [{}, []], [{ nested: [2 ** 53] }]].map((input) =>
        expect(sendPipeline(ctx, 'EVENTS', json(input))).rejects.toThrow(TypeError),
      ),
    )
    await expect(
      sendPipeline(ctx, 'EVENTS', new Uint8Array(PIPELINE_MAX_BYTES + 1)),
    ).rejects.toThrow(RangeError)
    expect(send).not.toHaveBeenCalled()
  })

  it('distinguishes missing bindings and propagates rejected sends without replay', async () => {
    const send = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('busy'))
    const ctx = new Invocation({ EVENTS: { send } })
    const data = json([{ id: 1 }])
    await expect(sendPipeline(ctx, 'MISSING', data)).rejects.toThrow(MissingBinding)
    await expect(sendPipeline(ctx, 'EVENTS', data)).rejects.toThrow('busy')
    expect(send).toHaveBeenCalledOnce()
  })
})

describe('Workers Analytics', () => {
  it('keeps column, byte and write limits in sync with Blood', () => {
    const lines = readFileSync(
      new URL('../pkg/workers/src/host/analytics.blood', import.meta.url),
      'utf8',
    ).split('\n')
    for (const [name, limit] of Object.entries({
      ANALYTICS_MAX_COLUMNS,
      ANALYTICS_MAX_INDEX_BYTES,
      ANALYTICS_MAX_BLOB_BYTES,
      ANALYTICS_MAX_WRITES,
      PIPELINE_MAX_BYTES,
    })) {
      expect(lines).toContain(`pub const ${name}: u64 = ${limit}u64`)
    }
  })
  it('checks UTF-8 byte budgets and column counts before writing', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const ctx = new Invocation({ DATA: { writeDataPoint } })
    const write = (point: unknown) =>
      runAnalyticsCall('analytics.write', { binding: 'DATA', point }, ctx)
    const valid = {
      index: 'é'.repeat(48),
      blobs: ['é'.repeat(8192), null],
      doubles: Array.from({ length: 20 }, () => 1.5),
    }
    await write(valid)
    await expect(write({ ...valid, index: valid.index + 'a' })).rejects.toThrow('index')
    await expect(write({ ...valid, blobs: [...valid.blobs, 'a'] })).rejects.toThrow('payload')
    await expect(
      write({ ...valid, blobs: Array.from({ length: 21 }, () => null) }),
    ).rejects.toThrow('columns')
    await Promise.all(
      [Number.NaN, Infinity, -Infinity].map((value) =>
        expect(write({ ...valid, doubles: [1, value, 2] })).rejects.toThrow('double'),
      ),
    )
    expect(ctx.analyticsWrites).toBe(1)
    expect(writeDataPoint).toHaveBeenCalledOnce()
  })
  it('preserves arbitrary index bytes, empty buffers and nulls without retaining the input', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const ctx = new Invocation({ DATA: { writeDataPoint } })
    const input = Buffer.from([99, 0, 255, 1, 2, 128, 3, 98])
    const point = { index: 2, blobs: [null, 0, 1, 3], doubles: [0, -1.5] }
    await runAnalyticsCall(
      'analytics.writeBytes',
      { binding: 'DATA', point },
      ctx,
      input.subarray(1, -1),
    )
    input.fill(0)
    expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
      indexes: [Uint8Array.of(0, 255).buffer],
      blobs: [null, new ArrayBuffer(0), Uint8Array.of(1).buffer, Uint8Array.of(2, 128, 3).buffer],
      doubles: [0, -1.5],
    })
    expect(ctx.analyticsWrites).toBe(1)
  })

  it.each([
    [97, [], 97],
    [null, [16385], 16385],
    [1, [2], 2],
    [1, [1], 3],
    [0, [-1], 0],
    ['str', [0], 0],
    [null, [1.5], 2],
    [null, [null, 'str'], 0],
    [null, Array.from({ length: 21 }, () => 0), 0],
  ])(
    'rejects malformed binary point index %j, blobs %j and size %i before writing',
    async (index, blobs, size) => {
      const writeDataPoint = vi.fn<() => void>()
      const ctx = new Invocation({ DATA: { writeDataPoint } })
      const point = { index, blobs, doubles: [] }
      await expect(
        runAnalyticsCall(
          'analytics.writeBytes',
          { binding: 'DATA', point },
          ctx,
          new Uint8Array(size),
        ),
      ).rejects.toThrow('Analytics Engine')
      expect(writeDataPoint).not.toHaveBeenCalled()
      expect(ctx.analyticsWrites).toBe(0)
    },
  )

  it('counts writes across datasets but not across invocations', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const env = { A: { writeDataPoint }, B: { writeDataPoint } }
    const ctx = new Invocation(env)
    const point = { index: null, blobs: [], doubles: [1] }
    await Promise.all(
      Array.from({ length: 249 }, (_, i) =>
        runAnalyticsCall('analytics.write', { binding: i % 2 ? 'A' : 'B', point }, ctx),
      ),
    )
    const binary = { binding: 'A', point: { index: 96, blobs: [16384], doubles: [] } }
    const bytes = new Uint8Array(96 + 16384)
    await runAnalyticsCall('analytics.writeBytes', binary, ctx, bytes)
    await expect(runAnalyticsCall('analytics.writeBytes', binary, ctx, bytes)).rejects.toThrow(
      'limit',
    )
    await expect(runAnalyticsCall('analytics.write', { binding: 'A', point }, ctx)).rejects.toThrow(
      'limit',
    )
    await runAnalyticsCall('analytics.write', { binding: 'A', point }, new Invocation(env))
    expect(writeDataPoint).toHaveBeenCalledTimes(251)
  })
  it.each([
    { row: [] },
    { row: new Map() },
    { row: { count: NaN } },
    { row: { count: Infinity } },
    { row: { count: 2 ** 53 } },
    { row: { count: undefined } },
    { row: { nested: [{ column: new Date(0) }] } },
  ])('refuses non-object or lossy SQL rows $row', async ({ row }) => {
    const result = {
      data: [row],
      rows: 1,
      statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
    }
    const ctx = new Invocation({ SQL: { query: () => Promise.resolve(result) } })
    const request = { binding: 'SQL', query: 'SELECT count()', params: [] }
    await expect(runAnalyticsCall('analytics.query', request, ctx)).rejects.toThrow('Invalid')
  })

  it('preserves nulls, stringified large integers and nested JSON in result columns', async () => {
    const row = {
      events: [null, { id: '18446744073709551615', n: Number.MAX_SAFE_INTEGER }],
      ratio: 0.25,
    }
    const result = {
      data: [row],
      rows: 1,
      statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 },
    }
    const ctx = new Invocation({ SQL: { query: () => Promise.resolve(result) } })
    const request = { binding: 'SQL', query: 'SELECT events, ratio', params: {} }
    expect(await runAnalyticsCall('analytics.query', request, ctx)).toEqual(
      json({ result, retryable: false }),
    )
  })

  it('forwards named parameters, rejects nested values and checks result shape', async () => {
    const query = vi.fn<() => Promise<unknown>>().mockResolvedValue({ data: [], rows: 1 })
    const ctx = new Invocation({ SQL: { query } })
    const request = { binding: 'SQL', query: 'SELECT $count', params: { count: 0 } }
    await expect(runAnalyticsCall('analytics.query', request, new Invocation({}))).rejects.toThrow(
      MissingBinding,
    )
    await expect(
      runAnalyticsCall('analytics.query', { ...request, params: { count: {} } }, ctx),
    ).rejects.toThrow('request')
    await expect(runAnalyticsCall('analytics.query', request, ctx)).rejects.toThrow('response')
    expect(query).toHaveBeenCalledExactlyOnceWith({ query: request.query, params: request.params })
  })
})

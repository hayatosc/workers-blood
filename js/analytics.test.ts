import { describe, expect, it, vi } from 'vitest'
import { runAnalyticsCall } from './analytics.ts'
import { Invocation, MissingBinding } from './invocation.ts'

describe('Workers Analytics', () => {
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
    await expect(write({ ...valid, doubles: [Number.NaN] })).rejects.toThrow('double')
    expect(writeDataPoint).toHaveBeenCalledOnce()
  })
  it('counts writes across datasets but not across invocations', async () => {
    const writeDataPoint = vi.fn<() => void>()
    const env = { A: { writeDataPoint }, B: { writeDataPoint } }
    const ctx = new Invocation(env)
    const point = { index: null, blobs: [], doubles: [1] }
    await Promise.all(
      Array.from({ length: 250 }, (_, i) =>
        runAnalyticsCall('analytics.write', { binding: i % 2 ? 'A' : 'B', point }, ctx),
      ),
    )
    await expect(runAnalyticsCall('analytics.write', { binding: 'A', point }, ctx)).rejects.toThrow(
      'limit',
    )
    await runAnalyticsCall('analytics.write', { binding: 'A', point }, new Invocation(env))
    expect(writeDataPoint).toHaveBeenCalledTimes(251)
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

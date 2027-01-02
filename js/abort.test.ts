import { expect, it, vi } from 'vitest'
import { abortSignal, runAbortCall } from './abort.ts'
import { Invocation } from './invocation.ts'

function fixture() {
  const ctx = new Invocation({})
  const call = (op: string, args: Record<string, unknown>): unknown =>
    JSON.parse(new TextDecoder().decode(runAbortCall(op, args, ctx)) || 'null')
  return { ctx, call }
}

it('joins saved signals and passes the reason of a controller on', () => {
  const { ctx, call } = fixture()
  call('abort.controller', {})
  call('abort.timeout', { timeout_ms: 60_000 })
  call('abort.any', { ids: [1, 2] })
  expect(call('abort.aborted', { id: 3 })).toBe(false)
  call('abort.abort', { id: 1, reason: 'enough' })
  expect(call('abort.aborted', { id: 3 })).toBe(true)
  expect(call('abort.aborted', { id: 2 })).toBe(false)
  expect(abortSignal(ctx, 3).reason).toMatchObject({ name: 'AbortError', message: 'enough' })
})

it('aborts after the timeout, and without a reason by default', async () => {
  const { ctx, call } = fixture()
  call('abort.timeout', { timeout_ms: 5 })
  await vi.waitFor(() => expect(call('abort.aborted', { id: 1 })).toBe(true))
  expect(abortSignal(ctx, 1).reason).toMatchObject({ name: 'TimeoutError' })
  call('abort.controller', {})
  call('abort.abort', { id: 2 })
  expect(abortSignal(ctx, 2).reason).toMatchObject({ name: 'AbortError' })
})

it('refuses what is not a saved signal', () => {
  const { ctx, call } = fixture()
  ctx.save({})
  expect(() => call('abort.any', { ids: [1] })).toThrow('Invalid abort signal')
  expect(() => call('abort.abort', { id: 1 })).toThrow('Invalid abort controller')
  expect(() => call('abort.timeout', {})).toThrow('Missing signal timeout')
  expect(() => call('abort.request', {})).toThrow('Missing incoming request signal')
})

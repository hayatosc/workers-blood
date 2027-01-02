import { expect, it, vi } from 'vitest'
import { MissingBinding } from './invocation.ts'
import { PendingCalls } from './pending.ts'

const none = new Uint8Array()
const setup = (code: number, available = true) => {
  const call = vi.fn<() => Promise<Uint8Array>>().mockResolvedValue(Uint8Array.of(7))
  const waitUntil = vi.fn<(work: () => Promise<unknown>) => number>().mockReturnValue(code)
  return { call, waitUntil, calls: new PendingCalls(call, waitUntil, () => available) }
}

it('hands out each result once', async () => {
  const { calls } = setup(0)
  const id = calls.start('kv.get', {}, none)
  expect(await calls.finish(id)).toEqual(Uint8Array.of(7))
  await expect(calls.finish(id)).rejects.toThrow('Unknown call')
  expect(calls.defer(id)).toBe(-1)
})

it.each([
  [0, 1],
  [-1, 0],
])('with the waitUntil code %i runs a call left in the background %i times', async (code, runs) => {
  const { call, calls } = setup(code)
  expect(calls.defer(calls.start('kv.put', {}, none))).toBe(code)
  await new Promise((resolve) => setTimeout(resolve))
  expect(call).toHaveBeenCalledTimes(runs)
})

it('tells a missing binding from an unknown call', async () => {
  const { call, calls } = setup(0, false)
  expect(calls.start('kv.get', {}, none)).toBe(0)
  await expect(calls.finish(0)).rejects.toThrow(MissingBinding)
  expect(calls.defer(0)).toBe(-2)
  expect(call).not.toHaveBeenCalled()
})

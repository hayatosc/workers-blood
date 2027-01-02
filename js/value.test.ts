import { describe, expect, it, vi } from 'vitest'
import { Invocation } from './invocation.ts'
import { runValueCall } from './value.ts'

function setup() {
  const ctx = new Invocation({})
  const cancel = vi.fn<() => void>()
  const { id: stream } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
  const { id } = ctx.save({ size: 1, run: () => 2 })
  const call = (key: string, ...rest: unknown[]) =>
    runValueCall(
      'value.call',
      { id, key, args: [{ kind: 'stream', id: stream }, ...rest] },
      new Uint8Array(),
      ctx,
    )
  return { ctx, cancel, stream, call }
}

describe('calls with a stream', () => {
  it.each(['missing', 'size'])('leaves the stream alone when %s is no method', async (key) => {
    const { ctx, cancel, stream, call } = setup()
    await expect(call(key)).rejects.toThrow(TypeError)
    expect(cancel).not.toHaveBeenCalled()
    expect(ctx.streams.take(stream)).toBeInstanceOf(ReadableStream)
  })

  it.each([{ kind: 'other' }, { kind: 'bytes', size: 9 }, { kind: 'stream', id: 9 }])(
    'cancels the stream when a later argument is invalid: %o',
    async (argument) => {
      const { cancel, call } = setup()
      await expect(call('run', argument)).rejects.toThrow(/Invalid call arguments|Unknown stream/)
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it.each(['value.call', 'value.construct'])(
    'cancels a stream that a failed %s left',
    async (op) => {
      const { ctx, cancel, stream } = setup()
      const { id } = ctx.save(function refuse() {
        throw new RangeError('refused')
      })
      const args = { id, args: [{ kind: 'stream', id: stream }] }
      await expect(runValueCall(op, args, new Uint8Array(), ctx)).rejects.toThrow('refused')
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

  it('keeps a promise that it constructed', async () => {
    const { ctx } = setup()
    const { id } = ctx.save(Promise)
    const executor = ctx.save((resolve: (value: number) => void) => resolve(1))
    const args = { id, args: [{ kind: 'value', id: executor.id }] }
    await runValueCall('value.construct', args, new Uint8Array(), ctx)
    expect(ctx.value(executor.id + 1)).toBeInstanceOf(Promise)
  })
})

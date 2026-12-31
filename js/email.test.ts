import { describe, expect, it, vi } from 'vitest'
import { EmailDelivery, type EmailMessageLike } from './email.ts'
import { Invocation, json } from './invocation.ts'

function fixture(overrides: Partial<EmailMessageLike> = {}) {
  const ctx = new Invocation({})
  const forward = vi.fn<EmailMessageLike['forward']>().mockResolvedValue(undefined)
  const setReject = vi.fn<EmailMessageLike['setReject']>()
  const read = vi.fn<() => ReadableStream<Uint8Array>>(
    () =>
      new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(0, 255))
          c.close()
        },
      }),
  )
  const delivery = new EmailDelivery({
    from: '',
    to: 'inbox@example.com',
    headers: new Headers({ Subject: 'test' }),
    rawSize: 2,
    get raw() {
      return read()
    },
    forward,
    setReject,
    ...overrides,
  })
  const call = (op: string, args: Record<string, unknown> = {}) => delivery.run(op, args, ctx)
  return { ctx, delivery, read, setReject, forward, call }
}

describe('Email Worker deliveries', () => {
  it('allows a null reverse path and opens raw MIME bytes at most once', async () => {
    const { delivery, read, ctx, call } = fixture()
    expect(delivery.envelope).toEqual(
      json({ sender: '', recipient: 'inbox@example.com', raw_size: 2, can_be_forwarded: null }),
    )
    expect(call('email.header', { name: 'SUBJECT' })).toEqual(json('test'))
    expect(call('email.header', { name: 'Missing' })).toEqual(json(null))
    expect(read).not.toHaveBeenCalled()
    expect(call('email.raw')).toEqual(json({ id: 1 }))
    expect(() => call('email.raw')).toThrow('already taken')
    expect(read).toHaveBeenCalledOnce()
    expect(await ctx.streams.run('stream.read', 1)).toEqual(Uint8Array.of(0, 255))
    expect(await ctx.streams.run('stream.read', 1)).toHaveLength(0)
    await expect(delivery.finish()).rejects.toThrow('Missing email disposition')
  })

  const decisions = ['email.accept', 'email.reject', 'email.forward']
  it.each(decisions)('defers %s and excludes competing decisions', async (op) => {
    const { delivery, read, setReject, forward, call } = fixture({ canBeForwarded: true })
    const args = { reason: 'unknown recipient', destination: 'team@example.com' }
    expect(call(op, args)).toEqual(json(true))
    for (const next of [...decisions, 'email.raw']) {
      expect(() => call(next, args)).toThrow('already handled')
    }
    expect(read).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
    await delivery.finish()
    await expect(delivery.finish()).rejects.toThrow('Email already handled')
    expect(forward.mock.calls).toEqual(op === 'email.forward' ? [[args.destination]] : [])
    expect(setReject.mock.calls).toEqual(op === 'email.reject' ? [[args.reason]] : [])
  })

  it('propagates a failed forward without issuing a permanent rejection or retrying locally', async () => {
    const { delivery, forward, setReject, call } = fixture()
    forward.mockRejectedValueOnce(new Error('temporary failure'))
    call('email.forward', { destination: 'team@example.com' })
    await expect(delivery.finish()).rejects.toThrow('temporary failure')
    await expect(delivery.finish()).rejects.toThrow('Email already handled')
    expect(forward).toHaveBeenCalledOnce()
    expect(setReject).not.toHaveBeenCalled()
  })

  it('rejects unavailable forwarding and invalid decisions without changing state', async () => {
    const { delivery, forward, setReject, call } = fixture({ canBeForwarded: false })
    expect(() => call('email.forward', { destination: 'a@example.com' })).toThrow(
      'cannot be forwarded',
    )
    const other = fixture()
    for (const input of ['', '  ', 'a\rb', 'a\nb', 'a\0b']) {
      expect(() => call('email.reject', { reason: input })).toThrow('rejection reason')
      expect(() => other.call('email.forward', { destination: input })).toThrow('destination')
    }
    call('email.accept')
    await delivery.finish()
    expect(forward).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })

  it.each([
    { to: '' },
    { to: 'a\nb' },
    { from: 'a\rb' },
    { rawSize: 0.5 },
    { rawSize: -1 },
    { rawSize: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects malformed envelopes before running Wasm %#', (overrides) => {
    expect(() => fixture(overrides)).toThrow('Invalid email envelope')
  })
})

import { describe, expect, it, vi } from 'vitest'
import { Invocation, MissingBinding, json } from './invocation.ts'
import { openService, RpcStub } from './rpc.ts'
import { runDurableCall } from './durable.ts'

describe('service bindings', () => {
  it('isolates handles, keeps the receiver and distinguishes services from object stubs', async () => {
    const service = {
      fetch: globalThis.fetch,
      title: 'cart',
      describe(id: number) {
        return `${this.title}/${id}`
      },
    }
    const ctx = new Invocation({ STORE: service })
    expect(openService(ctx, 'STORE')).toEqual(json({ id: 1 }))
    const stub = ctx.value(1)
    if (!(stub instanceof RpcStub)) throw new Error('Missing service')
    expect(await stub.rpc('describe', json([3]))).toEqual(json('cart/3'))
    await expect(stub.rpc('constructor', json([]))).rejects.toThrow('Invalid Service method')
    await expect(
      runDurableCall('durable.rpc', { id: 1, method: 'describe' }, json([3]), ctx),
    ).rejects.toThrow('Invalid Durable Object stub')
    expect(() => new Invocation({}).value(1)).toThrow('Unknown value')
  })
  it('only applies props to an explicitly selected loopback factory', () => {
    const factory = vi.fn<() => unknown>(() => ({ fetch: globalThis.fetch }))
    const ctx = new Invocation({})
    const local = { exports: { Store: factory }, props: json({ tenant: 'a' }) }
    expect(() => openService(ctx, 'Store')).toThrow(MissingBinding)
    expect(() => openService(ctx, 'constructor', local)).toThrow(MissingBinding)
    expect(openService(ctx, 'Store', local)).toEqual(json({ id: 1 }))
    expect(factory).toHaveBeenCalledExactlyOnceWith({ props: { tenant: 'a' } })
  })
})

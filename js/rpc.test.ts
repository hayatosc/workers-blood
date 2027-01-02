import { describe, expect, it, vi } from 'vitest'
import { Invocation, MissingBinding, bindingMethod, json } from './invocation.ts'
import { decodeRpcReply, openService, RpcStub } from './rpc.ts'
import { encodeResponse } from './abi.ts'
import { runDurableCall } from './durable.ts'

describe('service bindings', () => {
  it('invokes a remote method with its receiver without looking up nested RPC properties', () => {
    const read = new Proxy(
      function (this: { prefix: string }, name: string) {
        return this.prefix + name
      },
      {
        get(_method, key) {
          throw new TypeError(`Unexpected RPC property ${String(key)}`)
        },
      },
    )
    const lookup = vi.fn<() => void>()
    const receiver = {
      prefix: 'items/',
      get read() {
        lookup()
        return read
      },
    }
    expect(bindingMethod(receiver, 'read')('tea')).toBe('items/tea')
    expect(lookup).toHaveBeenCalledOnce()
  })

  it('releases the transferred stream if the RPC response cannot be constructed', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const invalid = [
      [new Uint8Array(), 'truncated at offset 0'],
      [await encodeResponse(new Response('duplicate')), 'Unexpected response stream'],
      [await encodeResponse(new Response(null, { status: 204 })), 'Unexpected response stream'],
    ] as const
    for (const [head, reason] of invalid) {
      const { id } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
      expect(() => decodeRpcReply({ id, head }, ctx.streams)).toThrow(reason)
      expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    }
    expect(cancel).toHaveBeenCalledTimes(invalid.length)
  })

  it('keeps one-based handles for every saved value in its own invocation', () => {
    const left = new Invocation({})
    const right = new Invocation({})
    const values = [undefined, null, false, 0, {}, Symbol('opaque')]
    const handles = values.map((value) => left.save(value))
    expect(right.save('other')).toEqual({ id: 1 })
    for (const [index, { id }] of handles.entries()) {
      expect(id).toBe(index + 1)
      expect(left.value(id)).toBe(values[index])
    }
    expect(right.value(1)).toBe('other')
    for (const id of [0, -1, 1.5, '1', null, NaN, values.length + 1, 2 ** 32 + 1]) {
      expect(() => left.value(id)).toThrow('Unknown value')
    }
  })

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
  it('binds a reusable HTTP client to one RPC method and preserves its receiver', async () => {
    const requests = [
      new Request('https://service.example/1'),
      new Request('https://service.example/2'),
    ]
    const lookup = vi.fn<(request: Request) => Response>(function (
      this: { label: string },
      request,
    ) {
      return new Response(this.label + new URL(request.url).pathname)
    })
    const stub = new RpcStub({ fetch: globalThis.fetch, label: 'item', lookup }, 'Service')
    const client = stub.requestClient('lookup')
    expect(
      await Promise.all(requests.map(async (request) => (await client.fetch(request)).text())),
    ).toEqual(['item/1', 'item/2'])
    expect(lookup.mock.calls).toEqual(requests.map((request) => [request]))
    expect(() => stub.requestClient('fetch')).toThrow('Invalid Service method')
    expect(() => stub.requestClient('missing')).toThrow('Missing Service method')
  })

  it('releases non-HTTP results from RPC request handlers', async () => {
    const cancel = vi.fn<() => void>()
    const dispose = vi.fn<() => void>()
    const read = vi
      .fn<() => unknown>()
      .mockReturnValueOnce(new ReadableStream<Uint8Array>({ cancel }))
      .mockReturnValueOnce({ [Symbol.dispose]: dispose })
    const stub = new RpcStub({ fetch: globalThis.fetch, read }, 'Durable Object')
    const client = stub.requestClient('read')
    const request = new Request('https://service.example/')
    await expect(client.fetch(request)).rejects.toThrow('Expected RPC response')
    await expect(client.fetch(request)).rejects.toThrow('Expected RPC response')
    expect(cancel).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('passes the RPC stream through before any bytes are available', async () => {
    const cancel = vi.fn<(reason: unknown) => void>()
    const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
    const download = vi.fn<() => ReadableStream<Uint8Array>>().mockReturnValue(source)
    const stub = new RpcStub({ fetch: globalThis.fetch, download }, 'Service')
    const ctx = new Invocation({})
    expect(
      await stub.call({ method: 'download' }, json(['part']), ctx.streams, 'service.rpcStream'),
    ).toEqual(json({ id: 1 }))
    expect(download).toHaveBeenCalledExactlyOnceWith('part')
    const body = ctx.streams.take(1)
    expect(body).toBe(source)
    await body.cancel('done')
    expect(cancel).toHaveBeenCalledExactlyOnceWith('done')
  })

  it('cancels a stream received by a JSON call and rejects forged stream handles', async () => {
    const cancel = vi.fn<() => void>()
    const dispose = vi.fn<() => void>()
    const source = new ReadableStream<Uint8Array>({ cancel })
    const read = vi
      .fn<() => unknown>()
      .mockReturnValueOnce(source)
      .mockReturnValueOnce({
        id: 1,
        [Symbol.dispose]: dispose,
      })
    const stub = new RpcStub({ fetch: globalThis.fetch, read }, 'Service')
    const ctx = new Invocation({})
    await expect(stub.rpc('read', json([]))).rejects.toThrow(TypeError)
    expect(cancel).toHaveBeenCalledOnce()
    await expect(
      stub.call({ method: 'read' }, json([]), ctx.streams, 'service.rpcStream'),
    ).rejects.toThrow(TypeError)
    expect(dispose).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it.each(['service.rpc', 'service.rpcStream'] as const)(
    'cancels an unexpected response body from %s',
    async (op) => {
      const ctx = new Invocation({})
      const cancel = vi.fn<() => void>()
      const read = () => new Response(new ReadableStream<Uint8Array>({ cancel }))
      const stub = new RpcStub({ fetch: globalThis.fetch, read }, 'Service')
      await expect(stub.call({ method: 'read' }, json([]), ctx.streams, op)).rejects.toThrow(
        'Unexpected RPC response',
      )
      expect(cancel).toHaveBeenCalledOnce()
      expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
    },
  )

  it('accepts only unused Response objects for HTTP results and releases mismatched streams', async () => {
    const ctx = new Invocation({})
    const cancel = vi.fn<() => void>()
    const used = new Response('finished')
    await used.text()
    const read = vi
      .fn<() => unknown>()
      .mockReturnValueOnce({ status: 200, body: null })
      .mockReturnValueOnce(new ReadableStream<Uint8Array>({ cancel }))
      .mockReturnValueOnce(used)
    const stub = new RpcStub({ fetch: globalThis.fetch, read }, 'Service')
    const call = () => stub.call({ method: 'read' }, json([]), ctx.streams, 'service.rpcResponse')
    await expect(call()).rejects.toThrow('Expected RPC response')
    await expect(call()).rejects.toThrow('Unexpected RPC stream')
    expect(cancel).toHaveBeenCalledOnce()
    await expect(call()).rejects.toThrow('Response body already consumed')
    expect(() => ctx.streams.take(1)).toThrow('Unknown stream')
  })

  it('transfers a trailing RPC stream once and does not reuse the original ID', async () => {
    const ctx = new Invocation({})
    const body = new Blob(['hello']).stream()
    const { id } = ctx.streams.add(body)
    const relay = vi.fn<
      (prefix: string, body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>
    >((_, value) => value)
    const stub = new RpcStub({ fetch: globalThis.fetch, relay }, 'Service')
    const args = { method: 'relay', stream: id }
    expect(await stub.call(args, json(['notes']), ctx.streams, 'service.rpcStream')).toEqual(
      json({ id: 2 }),
    )
    expect(relay).toHaveBeenCalledExactlyOnceWith('notes', body)
    await expect(
      stub.call(args, json(['notes']), ctx.streams, 'service.rpcStream'),
    ).rejects.toThrow('Unknown stream')
    expect(await new Response(ctx.streams.take(2)).text()).toBe('hello')
  })

  it.each([
    ['missing', 'Missing Service method'],
    ['fail', 'failed'],
  ])('releases RPC inputs when %s rejects the call', async (method, reason) => {
    const ctx = new Invocation({})
    const fail = vi.fn<() => Promise<never>>().mockRejectedValue(new Error('failed'))
    const stub = new RpcStub({ fetch: globalThis.fetch, fail }, 'Service')
    const cancel = vi.fn<() => void>()
    const { id } = ctx.streams.add(new ReadableStream<Uint8Array>({ cancel }))
    await expect(
      stub.call({ method, stream: id }, json([]), ctx.streams, 'service.rpc'),
    ).rejects.toThrow(reason)
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
    expect(fail).toHaveBeenCalledTimes(method === 'fail' ? 1 : 0)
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

  it('rejects integer precision loss before calling a service or a loopback factory', async () => {
    const save = vi.fn<() => void>()
    const stub = new RpcStub({ fetch: globalThis.fetch, save }, 'Service')
    const wire = new TextEncoder().encode('[{"id":9007199254740993}]')
    await expect(stub.rpc('save', wire)).rejects.toThrow('Invalid RPC number')
    expect(save).not.toHaveBeenCalled()
    const Store = vi.fn<() => void>()
    expect(() =>
      openService(new Invocation({}), 'Store', {
        exports: { Store },
        props: new TextEncoder().encode('{"id":-9007199254740993}'),
      }),
    ).toThrow('Invalid RPC number')
    expect(Store).not.toHaveBeenCalled()
  })

  it('keeps safe integers, fractions and nested JSON values intact', async () => {
    const values = [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, -0.25, false, null, '雪']
    const stub = new RpcStub(
      { fetch: globalThis.fetch, list: (items: unknown) => ({ items }) },
      'Service',
    )
    expect(await stub.rpc('list', json([values]))).toEqual(json({ items: values }))
  })

  it('disposes RPC results after encoding plain objects and arrays, including failed encodes', async () => {
    const release = vi.fn<() => void>()
    const read = (value: object) => Object.defineProperty(value, Symbol.dispose, { value: release })
    const stub = new RpcStub({ fetch: globalThis.fetch, read }, 'Durable Object')
    expect(await stub.rpc('read', json([{ id: 'abc' }]))).toEqual(json({ id: 'abc' }))
    expect(release).toHaveBeenCalledTimes(1)
    expect(await stub.rpc('read', json([[1, 2]]))).toEqual(json([1, 2]))
    expect(release).toHaveBeenCalledTimes(2)
    const invalid = new RpcStub(
      { fetch: globalThis.fetch, read: () => read({ id: 2n }) },
      'Service',
    )
    await expect(invalid.rpc('read', json([]))).rejects.toThrow(TypeError)
    expect(release).toHaveBeenCalledTimes(3)
  })

  it('rejects values which would silently change in a JSON result', async () => {
    const circular: unknown[] = []
    circular.push(circular)
    const sparse = Object.assign([1, 2], { extra: 3 })
    Reflect.deleteProperty(sparse, '0')
    const values = [
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      1n,
      undefined,
      new Date(0),
      new Uint8Array([1]),
      new Map(),
      () => false,
      circular,
      sparse,
      { [Symbol('hidden')]: 1 },
      Object.defineProperty({}, 'read', { get: () => 2, enumerable: true }),
      { toJSON: () => null },
    ]
    await Promise.all(
      values.map(async (value) => {
        const stub = new RpcStub(
          { fetch: globalThis.fetch, read: () => ({ value }) },
          'Durable Object',
        )
        await expect(stub.rpc('read', json([]))).rejects.toThrow(TypeError)
      }),
    )
  })
})

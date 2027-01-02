import type { Socket, connect as cloudflareConnect } from 'cloudflare:sockets'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, MissingBinding } from './invocation.ts'
import { RpcStub } from './rpc.ts'
import { Sockets } from './sockets.ts'

const connect = vi.hoisted(() => vi.fn<typeof cloudflareConnect>())
vi.mock('cloudflare:sockets', () => ({ connect }))

const empty = new Uint8Array()
const data = new Uint8Array([0, 128, 255])
const handle = { id: 1 }
const address = 'mail.example:143'

class Peer implements Socket {
  protocol?: 'tcp' | 'udp'
  opened: Socket['opened'] = Promise.resolve({ remoteAddress: '192.0.2.1:143' })
  closed = new Promise<void>(() => {})
  close = vi.fn<Socket['close']>().mockResolvedValue(undefined)
  startTls = vi.fn<() => Socket>(() => {
    throw new Error('TLS not available')
  })
  cancel = vi.fn<() => void>()
  finish = vi.fn<() => void>()
  write = vi.fn<(bytes: Uint8Array) => Promise<void>>().mockResolvedValue(undefined)
  incoming!: ReadableStreamDefaultController<Uint8Array>
  readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.incoming = controller
    },
    cancel: this.cancel,
  })
  writable = new WritableStream<Uint8Array>({ write: this.write, close: this.finish })
}

async function dial(peer: Peer, options: Record<string, unknown> = {}) {
  const sockets = new Sockets()
  connect.mockReturnValueOnce(peer)
  expect(await sockets.run('socket.connect', { address, ...options }, empty)).toEqual(json(handle))
  return sockets
}

afterEach(() => {
  vi.useRealTimers()
  connect.mockReset()
})

describe('bounded TCP reads', () => {
  it.each([false, true])(
    'keeps suffixes in order for concurrent callers with read-ahead %s',
    async (buffered) => {
      const peer = new Peer()
      const sockets = await dial(peer)
      if (buffered) await sockets.run('socket.read_ahead', { ...handle, size: 8 }, empty)
      const part = (size: number) => sockets.run('socket.readInto', handle, empty, size)
      const whole = () => sockets.run('socket.read', handle, empty)
      const pieces = Promise.all([part(1), part(2), whole(), part(4), part(3), whole()])
      peer.incoming.enqueue(empty)
      peer.incoming.enqueue(Uint8Array.of(1, 2, 3, 4, 5))
      peer.incoming.enqueue(Uint8Array.of(6, 7))
      peer.incoming.close()
      expect(await pieces).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2, 3),
        Uint8Array.of(4, 5),
        Uint8Array.of(6, 7),
        empty,
        empty,
      ])
      await sockets.run('socket.close', handle, empty)
    },
  )

  it('retains late data and a partial chunk when a read deadline expires', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    vi.useFakeTimers()
    const deadline = (value: number) =>
      sockets.run('socket.set_read_deadline', { ...handle, deadline: value }, empty)
    const first = () => sockets.run('socket.readInto', handle, empty, 1)
    await deadline(Date.now() + 10)
    const waiting = first().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10)
    expect(await waiting).toMatchObject({ name: 'TimeoutError' })
    peer.incoming.enqueue(data)
    await deadline(0)
    expect(await first()).toEqual(data.subarray(0, 1))
    await deadline(1)
    await expect(first()).rejects.toMatchObject({ name: 'TimeoutError' })
    await deadline(0)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(data.subarray(1))
    await sockets.run('socket.close', handle, empty)
  })

  it.each([0, -1, 1.5, 0x80000000])('rejects capacity %s without consuming input', async (size) => {
    const peer = new Peer()
    const sockets = await dial(peer)
    peer.incoming.enqueue(data)
    await expect(sockets.run('socket.readInto', handle, empty, size)).rejects.toThrow('capacity')
    expect(await sockets.run('socket.readInto', handle, empty, data.length)).toEqual(data)
    await sockets.run('socket.close', handle, empty)
  })
})

describe('TCP read-ahead', () => {
  it('pauses at the byte threshold, resumes in order and releases the original reader', async () => {
    const peer = new Peer()
    let chunks = 0
    peer.readable = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunks++
          controller.enqueue(Uint8Array.of(chunks, 255))
          if (chunks === 4) controller.close()
        },
        cancel: peer.cancel,
      },
      { highWaterMark: 0 },
    )
    const sockets = await dial(peer)
    const args = { ...handle, size: 4 }
    expect(await sockets.run('socket.read_ahead', args, empty)).toEqual(json(true))
    await expect.poll(() => chunks).toBe(2)
    await expect(sockets.run('socket.read_ahead', args, empty)).rejects.toThrow('read-ahead')
    await expect(sockets.run('socket.start_tls', handle, empty)).rejects.toThrow('read-ahead')
    expect(await sockets.run('socket.read', handle, empty)).toEqual(Uint8Array.of(1, 255))
    await expect.poll(() => chunks).toBe(3)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(Uint8Array.of(2, 255))
    expect(await sockets.run('socket.read', handle, empty)).toEqual(Uint8Array.of(3, 255))
    expect(await sockets.run('socket.read', handle, empty)).toEqual(Uint8Array.of(4, 255))
    expect(await sockets.run('socket.read', handle, empty)).toHaveLength(0)
    expect(peer.readable.locked).toBe(false)
    await sockets.run('socket.close', handle, empty)
    expect(peer.cancel).not.toHaveBeenCalled()
  })

  it('stops pending pulls when a buffered TCP handler returns', async () => {
    const peer = new Peer()
    const sockets = new Sockets()
    await sockets.accept(peer, async () => {
      await sockets.run('socket.read_ahead', { ...handle, size: 8 }, empty)
      await sockets.run('socket.write', handle, data)
    })
    expect(peer.cancel).toHaveBeenCalledOnce()
    expect(peer.readable.locked || peer.writable.locked).toBe(false)
  })

  it('keeps buffered reads available after closing the write side', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    await sockets.run('socket.read_ahead', { ...handle, size: 1 }, empty)
    peer.incoming.enqueue(data)
    await sockets.run('socket.close_write', handle, empty)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(data)
    await sockets.run('socket.close', handle, empty)
    expect(peer.cancel).toHaveBeenCalledOnce()
    expect(peer.readable.locked).toBe(false)
  })

  it('propagates a failed buffered read and releases both reader locks', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    await sockets.run('socket.read_ahead', { ...handle, size: 32 }, empty)
    peer.incoming.error(new Error('read failed'))
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('read failed')
    expect(peer.readable.locked).toBe(false)
    await sockets.run('socket.close', handle, empty)
    expect(peer.writable.locked).toBe(false)
    expect(peer.close).toHaveBeenCalledOnce()
  })

  it('preserves the handler error if cancelling a read-ahead source also fails', async () => {
    const peer = new Peer()
    peer.cancel.mockImplementationOnce(() => {
      throw new Error('cancel failed')
    })
    const sockets = new Sockets()
    await expect(
      sockets.accept(peer, async () => {
        await sockets.run('socket.read_ahead', { ...handle, size: 8 }, empty)
        throw new Error('handler failed')
      }),
    ).rejects.toThrow('handler failed')
    expect(peer.cancel).toHaveBeenCalledOnce()
    expect(peer.readable.locked || peer.writable.locked).toBe(false)
  })

  it.each([0, 2 ** 32, 1.5, -1])(
    'rejects a byte threshold of %s before consuming input',
    async (size) => {
      const peer = new Peer()
      const sockets = await dial(peer)
      await expect(sockets.run('socket.read_ahead', { ...handle, size }, empty)).rejects.toThrow(
        TypeError,
      )
      await sockets.run('socket.close', handle, empty)
      expect(peer.cancel).not.toHaveBeenCalled()
    },
  )
})

describe('Hyperdrive', () => {
  const args = { name: 'STORE' }
  const params = {
    host: 'db.example',
    ip: '240.0.0.3',
    port: 5432,
    user: 'demo',
    password: 'test-value',
    database: 'tasks',
  }

  it('opens a bound socket without materializing credentials or dialing a global address', async () => {
    const sockets = new Sockets()
    const peer = new Peer()
    const open = vi.fn<() => Socket>(() => peer)
    const STORE = {
      connect: open,
      get connectionString(): never {
        throw new Error('unexpected DSN read')
      },
      get password(): never {
        throw new Error('unexpected password read')
      },
    }
    expect(await sockets.hyperdrive('hyperdrive.connect', args, { STORE })).toEqual(json(handle))
    expect(open).toHaveBeenCalledExactlyOnceWith()
    expect(connect).not.toHaveBeenCalled()
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    expect(peer.write).toHaveBeenCalledOnce()
    peer.incoming.enqueue(data)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(data)
    await sockets.run('socket.close', handle, empty)
    expect(peer.close).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('Unknown socket')
  })

  it('reads only the requested fields and never calls connect for configuration', async () => {
    const sockets = new Sockets()
    const open = vi.fn<() => never>()
    const dsn = 'postgres://demo:test-value@db.example:5432/tasks'
    const parameterOnly = {
      connect: open,
      ...params,
      extra: 'ignore',
      get connectionString(): never {
        throw new Error('unexpected DSN read')
      },
    }
    const dsnOnly = {
      connect: open,
      connectionString: dsn,
      get password(): never {
        throw new Error('unexpected password read')
      },
    }
    expect(
      await sockets.hyperdrive('hyperdrive.parameters', args, { STORE: parameterOnly }),
    ).toEqual(json(params))
    expect(
      await sockets.hyperdrive('hyperdrive.connection_string', args, { STORE: dsnOnly }),
    ).toEqual(json(dsn))
    expect(open).not.toHaveBeenCalled()
  })

  it('rejects missing bindings and invalid parameters before opening a socket', async () => {
    const sockets = new Sockets()
    const open = vi.fn<() => never>()
    await expect(sockets.hyperdrive('hyperdrive.connect', args, {})).rejects.toThrow(MissingBinding)
    await expect(sockets.hyperdrive('hyperdrive.connect', args, { STORE: {} })).rejects.toThrow(
      'Invalid Hyperdrive binding',
    )
    const bad = [
      { port: 0 },
      { port: 65536 },
      { port: 1.5 },
      { port: '5432' },
      { host: ' ' },
      { ip: 42 },
      { user: null },
      { password: {} },
      { database: false },
    ]
    await Promise.all(
      bad.map(async (fields) => {
        const STORE = { connect: open, ...params, ...fields }
        await expect(sockets.hyperdrive('hyperdrive.parameters', args, { STORE })).rejects.toThrow(
          'Invalid Hyperdrive parameters',
        )
      }),
    )
    await expect(
      sockets.hyperdrive('hyperdrive.connection_string', args, {
        STORE: { connect: open, connectionString: '' },
      }),
    ).rejects.toThrow('Invalid Hyperdrive connection string')
    expect(open).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it('closes a failed dial without publishing a socket handle', async () => {
    const sockets = new Sockets()
    const peer = new Peer()
    peer.opened = Promise.reject(new Error('unavailable'))
    const STORE = { connect: () => peer }
    await expect(sockets.hyperdrive('hyperdrive.connect', args, { STORE })).rejects.toThrow(
      'unavailable',
    )
    expect(peer.close).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('Unknown socket')
  })
})

describe('Sockets', () => {
  it('routes a service connection through its own binding with the selected TCP options', async () => {
    const peer = new Peer()
    const dialService = vi.fn<typeof cloudflareConnect>().mockReturnValue(peer)
    const target = { fetch: globalThis.fetch, connect: dialService }
    const service = new RpcStub(target, 'Service')
    const sockets = new Sockets()
    expect(
      await sockets.connectService(service, {
        address,
        secure_transport: 'starttls',
        allow_half_open: true,
      }),
    ).toEqual(json(handle))
    expect(dialService).toHaveBeenCalledExactlyOnceWith(address, {
      secureTransport: 'starttls',
      allowHalfOpen: true,
    })
    expect(dialService.mock.contexts[0]).toBe(target)
    expect(connect).not.toHaveBeenCalled()
    await sockets.run('socket.close', handle, empty)
    expect(peer.close).toHaveBeenCalledOnce()
  })

  it('keeps unavailable service connections and object stubs off the global TCP dialer', async () => {
    const dialService = vi.fn<typeof cloudflareConnect>()
    const target = { fetch: globalThis.fetch, connect: dialService }
    const sockets = new Sockets()
    await expect(
      sockets.connectService(new RpcStub(target, 'Durable Object'), { address }),
    ).rejects.toThrow(TypeError)
    await expect(
      sockets.connectService(new RpcStub({ fetch: globalThis.fetch }, 'Service'), { address }),
    ).rejects.toThrow(TypeError)
    await expect(
      sockets.connectService(new RpcStub(target, 'Service'), {
        address,
        secure_transport: 'unknown',
      }),
    ).rejects.toThrow(TypeError)
    expect(dialService).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it('releases the inbound handle and stream locks when a TCP handler fails', async () => {
    const sockets = new Sockets()
    const peer = new Peer()
    await expect(
      sockets.accept(peer, async (event) => {
        expect(event).toEqual(json({ id: 1, protocol: 'tcp' }))
        expect(peer.readable.locked && peer.writable.locked).toBe(true)
        await expect(sockets.run('socket.receive', handle, empty)).rejects.toThrow(
          'protocol mismatch',
        )
        await expect(sockets.run('socket.start_tls', handle, empty)).rejects.toThrow('inbound')
        throw new Error('handler failed')
      }),
    ).rejects.toThrow('handler failed')
    expect(peer.readable.locked).toBe(false)
    expect(peer.writable.locked).toBe(false)
    await expect(sockets.run('socket.write', handle, data)).rejects.toThrow('Unknown socket')
    expect(connect).not.toHaveBeenCalled()
  })

  it('delivers one UDP frame per packet, including empty payloads, before EOF', async () => {
    const sockets = new Sockets()
    const peer = new Peer()
    peer.protocol = 'udp'
    peer.incoming.enqueue(empty)
    peer.incoming.enqueue(data)
    peer.incoming.close()
    await sockets.accept(peer, async (event) => {
      expect(event).toEqual(json({ id: 1, protocol: 'udp' }))
      await expect(
        sockets.run('socket.read_ahead', { ...handle, size: 32 }, empty),
      ).rejects.toThrow('read-ahead')
      await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('protocol mismatch')
      await expect(sockets.run('socket.readInto', handle, empty, 1)).rejects.toThrow(
        'protocol mismatch',
      )
      const receive = () => sockets.run('socket.receive', handle, empty)
      expect(await receive()).toEqual(Uint8Array.of(1))
      expect(await receive()).toEqual(Uint8Array.of(...data, 1))
      expect(await receive()).toEqual(empty)
      await sockets.run('socket.close', handle, empty)
    })
    expect(peer.close).toHaveBeenCalledOnce()
    expect(peer.readable.locked || peer.writable.locked).toBe(false)
  })

  it('releases a reader if the inbound writer was already locked', async () => {
    const peer = new Peer()
    const writer = peer.writable.getWriter()
    const handler = vi.fn<(bytes: Uint8Array) => Promise<void>>()
    await expect(new Sockets().accept(peer, handler)).rejects.toThrow(TypeError)
    expect(handler).not.toHaveBeenCalled()
    expect(peer.readable.locked).toBe(false)
    expect(peer.close).toHaveBeenCalledOnce()
    writer.releaseLock()
  })

  it('passes transport options, exposes optional addresses and transfers binary chunks including EOF', async () => {
    const peer = new Peer()
    const sockets = await dial(peer, { secure_transport: 'on', allow_half_open: true })
    expect(connect).toHaveBeenCalledWith(address, { secureTransport: 'on', allowHalfOpen: true })
    expect(await sockets.run('socket.local_addr', handle, empty)).toEqual(json(null))
    expect(await sockets.run('socket.remote_addr', handle, empty)).toEqual(json('192.0.2.1:143'))
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    expect(peer.write.mock.calls[0][0]).toEqual(data)
    const large = new Uint8Array(8192).fill(42)
    peer.incoming.enqueue(empty)
    peer.incoming.enqueue(large)
    peer.incoming.enqueue(data)
    peer.incoming.close()
    expect(
      await Promise.all([
        sockets.run('socket.read', handle, empty),
        sockets.run('socket.read', handle, empty),
      ]),
    ).toEqual([large, data])
    expect(await sockets.run('socket.read', handle, empty)).toEqual(empty)
    await sockets.run('socket.close', handle, empty)
    expect(peer.close).toHaveBeenCalledOnce()
    expect(peer.readable.locked || peer.writable.locked).toBe(false)
  })

  it('isolates handles, validates arguments and rejects stale or unknown operations', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    expect(connect).toHaveBeenCalledWith(address, { secureTransport: 'off', allowHalfOpen: false })
    await expect(new Sockets().run('socket.read', handle, empty)).rejects.toThrow('Unknown socket')
    await expect(
      sockets.run('socket.connect', { address, secure_transport: 'ssl' }, empty),
    ).rejects.toThrow(TypeError)
    await expect(
      sockets.run('socket.connect', { address, allow_half_open: 1 }, empty),
    ).rejects.toThrow(TypeError)
    await expect(sockets.run('socket.connect', {}, empty)).rejects.toThrow(TypeError)
    await expect(sockets.run('socket.read', { id: '1' }, empty)).rejects.toThrow(TypeError)
    await expect(
      sockets.run('socket.set_deadline', { ...handle, deadline: -1 }, empty),
    ).rejects.toThrow(TypeError)
    await expect(sockets.run('socket.unknown', handle, empty)).rejects.toThrow(
      'Unknown socket operation',
    )
    expect(connect).toHaveBeenCalledOnce()
    peer.close.mockRejectedValueOnce(new Error('close failed'))
    await expect(sockets.run('socket.close', handle, empty)).rejects.toThrow('close failed')
    await expect(sockets.run('socket.close', handle, empty)).rejects.toThrow('Unknown socket')
  })

  it('propagates synchronous dial errors and cleans up failed opens without allocating a handle', async () => {
    const sockets = new Sockets()
    const peer = new Peer()
    connect.mockImplementationOnce(() => {
      throw new Error('invalid address')
    })
    await expect(sockets.run('socket.connect', { address }, empty)).rejects.toThrow(
      'invalid address',
    )
    connect.mockImplementationOnce(() => {
      peer.opened = Promise.reject(new Error('refused'))
      peer.closed = Promise.reject(new Error('refused'))
      peer.close.mockRejectedValueOnce(new Error('already closed'))
      return peer
    })
    await expect(sockets.run('socket.connect', { address }, empty)).rejects.toThrow('refused')
    expect(peer.close).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('Unknown socket')
  })

  it('propagates stream failures', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    peer.incoming.error(new Error('read failed'))
    peer.write.mockRejectedValueOnce(new Error('write failed'))
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('read failed')
    await expect(sockets.run('socket.write', handle, data)).rejects.toThrow('write failed')
    await sockets.run('socket.close', handle, empty)
  })

  it('cancels only the read side, interrupting a pending read while writes still work', async () => {
    const peer = new Peer()
    const sockets = await dial(peer, { allow_half_open: true })
    const pending = sockets.run('socket.read', handle, empty)
    await Promise.resolve()
    await sockets.run('socket.close_read', handle, empty)
    await expect(pending).rejects.toThrow('closed')
    expect(peer.cancel).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('closed')
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    await sockets.run('socket.close', handle, empty)
  })

  it('finishes only the write side while reads still work', async () => {
    const peer = new Peer()
    const sockets = await dial(peer, { allow_half_open: true })
    await sockets.run('socket.close_write', handle, empty)
    expect(peer.finish).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.write', handle, data)).rejects.toThrow('closed')
    peer.incoming.enqueue(data)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(data)
    await sockets.run('socket.close', handle, empty)
  })

  it('closes both directions, rejecting blocked reads and writes and clearing timers', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    vi.useFakeTimers()
    const blocked = Promise.withResolvers<void>()
    peer.write.mockReturnValueOnce(blocked.promise)
    await sockets.run('socket.set_deadline', { ...handle, deadline: Date.now() + 100 }, empty)
    const read = sockets.run('socket.read', handle, empty)
    const write = sockets.run('socket.write', handle, data)
    await vi.advanceTimersByTimeAsync(1)
    await sockets.run('socket.close', handle, empty)
    await expect(read).rejects.toThrow('closed')
    await expect(write).rejects.toThrow('closed')
    expect(vi.getTimerCount()).toBe(0)
    blocked.resolve()
  })

  it('updates a pending read deadline, times out future reads and preserves late data on refresh', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    vi.useFakeTimers()
    const now = Date.now()
    const read = sockets.run('socket.read', handle, empty).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1)
    await sockets.run('socket.set_read_deadline', { ...handle, deadline: now + 10 }, empty)
    await vi.advanceTimersByTimeAsync(5)
    await sockets.run('socket.set_read_deadline', { ...handle, deadline: now + 30 }, empty)
    await vi.advanceTimersByTimeAsync(5)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(19)
    expect(await read).toMatchObject({ name: 'TimeoutError' })
    await expect(sockets.run('socket.read', handle, empty)).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    peer.incoming.enqueue(data)
    await expect(sockets.run('socket.start_tls', handle, empty)).rejects.toThrow('pending read')
    expect(peer.startTls).not.toHaveBeenCalled()
    await sockets.run('socket.set_read_deadline', { ...handle, deadline: now + 50 }, empty)
    expect(await sockets.run('socket.read', handle, empty)).toEqual(data)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors write-only deadlines and zero clears both timers, including far future deadlines', async () => {
    const peer = new Peer()
    const sockets = await dial(peer)
    vi.useFakeTimers()
    const blocked = Promise.withResolvers<void>()
    peer.write.mockReturnValueOnce(blocked.promise)
    await sockets.run(
      'socket.set_deadline',
      { ...handle, deadline: Date.now() + 3_000_000_000 },
      empty,
    )
    const read = sockets.run('socket.read', handle, empty)
    const write = sockets.run('socket.write', handle, data).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(2)
    await sockets.run('socket.set_write_deadline', { ...handle, deadline: Date.now() + 10 }, empty)
    await vi.advanceTimersByTimeAsync(10)
    expect(await write).toMatchObject({ name: 'TimeoutError' })
    await expect(sockets.run('socket.write', handle, data)).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    await sockets.run('socket.set_deadline', { ...handle, deadline: 0 }, empty)
    expect(vi.getTimerCount()).toBe(0)
    blocked.resolve()
    peer.incoming.enqueue(data)
    expect(await read).toEqual(data)
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    expect(peer.write).toHaveBeenCalledTimes(2)
  })

  it('upgrades with StartTLS, invalidating the old handle and inheriting both deadlines', async () => {
    const peer = new Peer()
    const upgraded = new Peer()
    const sockets = await dial(peer, { secure_transport: 'starttls' })
    expect(connect).toHaveBeenCalledWith(address, {
      secureTransport: 'starttls',
      allowHalfOpen: false,
    })
    peer.incoming.enqueue(data)
    await sockets.run('socket.write', handle, data)
    await sockets.run('socket.read', handle, empty)
    peer.startTls.mockImplementationOnce(() => {
      expect(peer.readable.locked || peer.writable.locked).toBe(false)
      return upgraded
    })
    await sockets.run('socket.set_deadline', { ...handle, deadline: 1 }, empty)
    const tls = { id: 2 }
    expect(await sockets.run('socket.start_tls', handle, empty)).toEqual(json(tls))
    expect(peer.readable.locked || peer.writable.locked).toBe(false)
    await expect(sockets.run('socket.read', handle, empty)).rejects.toThrow('Unknown socket')
    await expect(sockets.run('socket.read', tls, empty)).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    await expect(sockets.run('socket.write', tls, data)).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    await sockets.run('socket.set_deadline', { ...tls, deadline: 0 }, empty)
    upgraded.incoming.enqueue(data)
    expect(await sockets.run('socket.read', tls, empty)).toEqual(data)
    expect(await sockets.run('socket.write', tls, data)).toEqual(json(data.length))
    expect(upgraded.write).toHaveBeenCalledOnce()
    await sockets.run('socket.close', tls, empty)
    expect(upgraded.close).toHaveBeenCalledOnce()
    expect(peer.close).not.toHaveBeenCalled()
  })

  it('distinguishes a refused upgrade from a failed handshake that consumed the original socket', async () => {
    const peer = new Peer()
    const sockets = await dial(peer, { secure_transport: 'starttls' })
    await expect(sockets.run('socket.start_tls', handle, empty)).rejects.toThrow(
      'TLS not available',
    )
    expect(await sockets.run('socket.write', handle, data)).toEqual(json(data.length))
    const upgraded = new Peer()
    upgraded.opened = Promise.reject(new Error('handshake failed'))
    peer.startTls.mockReturnValueOnce(upgraded)
    await expect(sockets.run('socket.start_tls', handle, empty)).rejects.toThrow('handshake failed')
    expect(upgraded.close).toHaveBeenCalledOnce()
    await expect(sockets.run('socket.close', handle, empty)).rejects.toThrow('Unknown socket')
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { decodeResponse, encodeRequest, WireReader } from './abi.ts'
import {
  DURABLE_LIST_MAX_LIMIT,
  WEBSOCKET_MAX_EVENT_TIMEOUT_MS,
  encodeDurableAlarm,
  runDurableCall,
} from './durable.ts'
import { runFetchCall } from './fetch.ts'
import { Invocation, json, MissingBinding } from './invocation.ts'
import { RpcStub } from './rpc.ts'
import {
  broadcastWebSockets,
  countOpenWebSockets,
  forwardWebSocket,
  hibernatingWebSocket,
  WEBSOCKET_MAX_PENDING_BYTES,
  WEBSOCKET_MAX_PENDING_MESSAGES,
  WEBSOCKET_MAX_TAG_BYTES,
  WEBSOCKET_MAX_TAGS,
} from './websocket.ts'

const empty = new Uint8Array()
const text = 'abcdef01'.repeat(8)
const binding = 'OBJECT'

function fixture() {
  const id = { toString: () => text }
  const stub = {
    count: 0,
    reset() {
      this.count = 0
    },
    add(a: number, b: number) {
      this.count += a + b
      return Promise.resolve({ count: this.count })
    },
    fetch() {
      return new Response(String(this.count))
    },
  }
  const ns = {
    idFromName: vi.fn<(name: string) => typeof id>(() => id),
    idFromString: vi.fn<(value: string) => typeof id>((value) => {
      if (value !== text) throw new Error('wrong namespace')
      return id
    }),
    newUniqueId: vi.fn<() => typeof id>(() => id),
    get: vi.fn<(id: unknown, opts?: unknown) => typeof stub>(() => stub),
  }
  const jurisdiction = vi.fn<(scope: string) => typeof ns>(() => ns)
  const ctx = new Invocation({ OBJECT: { ...ns, jurisdiction } })
  const call = (op: string, args: Record<string, unknown>, body: Uint8Array = empty) =>
    runDurableCall(`durable.${op}`, { binding, ...args }, body, ctx)
  return { ctx, call, id, ns, stub, jurisdiction }
}

describe('Durable Object handles', () => {
  it('keeps WebSocket limits in sync with the native Blood layers', () => {
    const lines = readFileSync(
      new URL('../pkg/workers/src/host/websocket.blood', import.meta.url),
      'utf8',
    ).split('\n')
    expect(lines).toContain(`pub const WEBSOCKET_MAX_TAGS: u64 = ${WEBSOCKET_MAX_TAGS}`)
    expect(lines).toContain(`pub const WEBSOCKET_MAX_TAG_BYTES: u64 = ${WEBSOCKET_MAX_TAG_BYTES}`)
    expect(lines).toContain(
      `pub const WEBSOCKET_MAX_PENDING_MESSAGES: u64 = ${WEBSOCKET_MAX_PENDING_MESSAGES}`,
    )
    const normalized = lines.map((line) => line.replaceAll(/(?<=\d)_(?=\d)/gu, ''))
    expect(normalized).toContain(
      `pub const WEBSOCKET_MAX_PENDING_BYTES: u64 = ${WEBSOCKET_MAX_PENDING_BYTES}`,
    )
    expect(normalized).toContain(
      `pub const WEBSOCKET_MAX_EVENT_TIMEOUT_MS: u32 = ${WEBSOCKET_MAX_EVENT_TIMEOUT_MS}u32`,
    )
  })

  it('counts closed and failed sends separately without interrupting a tagged broadcast', () => {
    const { id } = fixture()
    const send = vi.fn<WebSocket['send']>().mockImplementationOnce(() => {
      throw new Error('socket closed while sending')
    })
    const skipped = vi.fn<WebSocket['send']>()
    const getWebSockets = vi
      .fn<(tag?: string) => Pick<WebSocket, 'readyState' | 'send'>[]>()
      .mockReturnValue([
        { readyState: WebSocket.OPEN, send },
        { readyState: WebSocket.CLOSING, send: skipped },
        { readyState: WebSocket.CLOSED, send: skipped },
        { readyState: WebSocket.OPEN, send },
      ])
    const group = { id, getWebSockets }
    expect(broadcastWebSockets(group, '', '茶')).toEqual(json({ sent: 1, skipped: 2, failed: 1 }))
    expect(getWebSockets).toHaveBeenCalledExactlyOnceWith('')
    expect(skipped).not.toHaveBeenCalled()
    expect(send.mock.calls).toEqual([['茶'], ['茶']])
    const data = Uint8Array.of(0, 255)
    expect(broadcastWebSockets(group, undefined, data)).toEqual(
      json({ sent: 2, skipped: 2, failed: 0 }),
    )
    expect(getWebSockets).toHaveBeenLastCalledWith()
    expect(send).toHaveBeenLastCalledWith(data)
  })

  it('counts only open tagged peers without sending a frame', () => {
    const { id } = fixture()
    const send = vi.fn<WebSocket['send']>()
    const getWebSockets = vi
      .fn<(tag?: string) => Pick<WebSocket, 'readyState' | 'send'>[]>()
      .mockReturnValue([
        { readyState: WebSocket.CONNECTING, send },
        { readyState: WebSocket.OPEN, send },
        { readyState: WebSocket.CLOSING, send },
        { readyState: WebSocket.CLOSED, send },
      ])
    const state = { id, getWebSockets }
    expect(countOpenWebSockets(state, '')).toBe(1)
    expect(getWebSockets).toHaveBeenCalledExactlyOnceWith('')
    expect(countOpenWebSockets(state, undefined)).toBe(1)
    expect(getWebSockets).toHaveBeenLastCalledWith()
    expect(send).not.toHaveBeenCalled()
    expect(() => countOpenWebSockets(state, 'x'.repeat(257))).toThrow(TypeError)
    expect(() => countOpenWebSockets(undefined, undefined)).toThrow(MissingBinding)
    expect(getWebSockets).toHaveBeenCalledTimes(2)
  })

  it('validates the broadcast tag before looking up sockets', () => {
    const { id } = fixture()
    const getWebSockets = vi.fn<(tag?: string) => WebSocket[]>().mockReturnValue([])
    const group = { id, getWebSockets }
    expect(() => broadcastWebSockets(undefined, undefined, 'data')).toThrow(MissingBinding)
    const longest = 'é'.repeat(128)
    for (const tag of [null, false, 0, ['tea'], `${longest}a`])
      expect(() => broadcastWebSockets(group, tag, '')).toThrow(TypeError)
    expect(getWebSockets).not.toHaveBeenCalled()
    expect(broadcastWebSockets(group, longest, '')).toEqual(
      json({ sent: 0, skipped: 0, failed: 0 }),
    )
    expect(getWebSockets).toHaveBeenCalledExactlyOnceWith(longest)
  })

  it('requires a Durable Object timeout API and keeps zero distinct from a missing argument', async () => {
    const { call, ctx, id } = fixture()
    await expect(call('websocketTimeout.get', {})).rejects.toThrow(MissingBinding)
    await expect(call('websocketTimeout.set', { timeout_ms: 1 })).rejects.toThrow(MissingBinding)
    const set = vi.fn<(ms?: number) => void>()
    const get = vi.fn<() => number | null>().mockReturnValue(null)
    ctx.durable = {
      id,
      setHibernatableWebSocketEventTimeout: set,
      getHibernatableWebSocketEventTimeout: get,
    }
    expect(await call('websocketTimeout.get', {})).toEqual(json(null))
    await expect(call('websocketTimeout.set', {})).rejects.toThrow(TypeError)
    await expect(call('websocketTimeout.set', { timeout_ms: 0 }, Uint8Array.of(1))).rejects.toThrow(
      TypeError,
    )
    expect(set).not.toHaveBeenCalled()
    expect(await call('websocketTimeout.set', { timeout_ms: 604_800_000 })).toEqual(empty)
    expect(set).toHaveBeenCalledExactlyOnceWith(604_800_000)
    await call('websocketTimeout.set', { timeout_ms: 0 })
    expect(set.mock.calls).toEqual([[604_800_000], []])
  })

  it.each([-1, 0.5, 604_800_001, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid WebSocket event timeout %s on both sides of the binding',
    async (timeout_ms) => {
      const { call, ctx, id } = fixture()
      const set = vi.fn<(ms?: number) => void>()
      ctx.durable = {
        id,
        setHibernatableWebSocketEventTimeout: set,
        getHibernatableWebSocketEventTimeout: () => timeout_ms,
      }
      await expect(call('websocketTimeout.set', { timeout_ms })).rejects.toThrow(TypeError)
      expect(set).not.toHaveBeenCalled()
      await expect(call('websocketTimeout.get', {})).rejects.toThrow(TypeError)
    },
  )

  it('leaves the configured auto-response intact on malformed requests', async () => {
    const { call, ctx, id } = fixture()
    await expect(call('autoResponse.get', {})).rejects.toThrow(MissingBinding)
    const setWebSocketAutoResponse = vi.fn<(pair?: WebSocketRequestResponsePair) => void>()
    const pair = { request: 'ping', response: 'pong' }
    ctx.durable = { id, setWebSocketAutoResponse, getWebSocketAutoResponse: () => pair }
    expect(await call('autoResponse.get', {})).toEqual(json(pair))
    await expect(call('autoResponse.set', { request: 'ping' })).rejects.toThrow(TypeError)
    await expect(call('autoResponse.set', { request: false, response: 'pong' })).rejects.toThrow(
      TypeError,
    )
    await expect(call('autoResponse.clear', {}, Uint8Array.of(1))).rejects.toThrow(TypeError)
    expect(setWebSocketAutoResponse).not.toHaveBeenCalled()
    await call('autoResponse.clear', {})
    expect(setWebSocketAutoResponse).toHaveBeenCalledExactlyOnceWith()
  })

  it.each(['Service', 'Durable Object'] as const)(
    'passes a %s upgrade and rejection through unchanged',
    async (kind) => {
      const url = 'https://app/socket?room=a'
      const headers = { upgrade: 'WebSocket', 'sec-websocket-protocol': 'room.v1' }
      const request = new Request(url, { headers })
      const denied = new Response('denied', { status: 403, headers: { 'x-room': 'a' } })
      const fetch = vi.fn<(req: Request) => Promise<Response>>().mockResolvedValue(denied)
      const target = new RpcStub({ fetch }, kind)
      expect((await forwardWebSocket(target, new Request(url))).status).toBe(400)
      expect(
        (await forwardWebSocket(target, new Request(url, { method: 'POST', headers }))).status,
      ).toBe(400)
      await expect(forwardWebSocket({ fetch }, request)).rejects.toThrow(TypeError)
      expect(fetch).not.toHaveBeenCalled()
      expect(await forwardWebSocket(target, request)).toBe(denied)
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch.mock.calls[0][0]).toBe(request)
      expect(denied.bodyUsed).toBe(false)
    },
  )

  it('rejects a missing hibernation API and malformed tags before opening a socket pair', () => {
    const acceptWebSocket = vi.fn<(socket: WebSocket, tags?: string[]) => void>()
    const state = { id: {}, acceptWebSocket }
    const headers = new Headers()
    expect(() => hibernatingWebSocket(undefined, headers, empty, [])).toThrow(MissingBinding)
    expect(() => hibernatingWebSocket({ id: {} }, headers, empty, [])).toThrow(MissingBinding)
    for (const tags of [
      'room',
      null,
      [null],
      ['room', 5],
      ['é'.repeat(129)],
      Array.from({ length: 11 }, (_, i) => String(i)),
    ]) {
      expect(() => hibernatingWebSocket(state, headers, empty, tags)).toThrow(TypeError)
    }
    expect(acceptWebSocket).not.toHaveBeenCalled()
  })

  it('reads the current ID only from an active object and ignores caller-supplied identifiers', async () => {
    const { ctx, call, id } = fixture()
    const other = '4'.repeat(64)
    ctx.env.id = other
    await expect(call('id', { id: other })).rejects.toThrow('No active Durable Object')
    ctx.durable = { id }
    expect(await call('id', { id: other })).toEqual(json(text))
    expect(ctx.values.size).toBe(0)
    ctx.durable = { id: { toString: () => 'invalid' } }
    await expect(call('id', {})).rejects.toThrow('Invalid Durable Object ID')
  })

  it('keeps the native named ID and scoped namespace until get, then reuses one stub for RPC and fetch', async () => {
    const { ctx, call, id, ns, jurisdiction } = fixture()
    expect(await call('idFromName', { value: 'orders', jurisdiction: 'eu' })).toEqual(
      json({ id: 1, text }),
    )
    expect(jurisdiction).toHaveBeenCalledWith('eu')
    expect(ns.idFromName).toHaveBeenCalledWith('orders')
    expect(ns.get).not.toHaveBeenCalled()
    expect(await call('stub', { id: 1, location_hint: 'weur' })).toEqual(json({ id: 2 }))
    expect(ns.get).toHaveBeenCalledExactlyOnceWith(id, { locationHint: 'weur' })
    expect(ns.get.mock.calls[0][0]).toBe(id)
    const args = { id: 2, method: 'add' }
    expect(await call('rpc', args, json([4, 5]))).toEqual(json({ count: 9 }))
    expect(await call('rpc', args, json([2, 1]))).toEqual(json({ count: 12 }))
    const request = await encodeRequest(new Request('https://object/'))
    const result = await runFetchCall('fetch.send', { target: 2, redirect: 'manual' }, request, ctx)
    expect(await decodeResponse(result).text()).toBe('12')
    expect(await call('rpc', { id: 2, method: 'reset' }, json([]))).toEqual(json(null))
    expect(ns.get).toHaveBeenCalledOnce()
  })

  it('keeps stub retry overrides independent of placement and platform defaults', async () => {
    const { call, id, ns } = fixture()
    await call('idFromName', { value: 'cart' })
    await call('stub', { id: 1, location_hint: null })
    await call('stub', { id: 1, retry: { max_retries: 0 } })
    await call('get', { name: 'cart', retry: { timeout_ms: 500 } })
    await call('get', {
      name: 'cart',
      location_hint: 'apac-ne',
      retry: { max_retries: 10, timeout_ms: 60_000 },
    })
    expect(ns.get.mock.calls).toEqual([
      [id],
      [id, { retry: { maxRetries: 0 } }],
      [id, { retry: { timeoutMs: 500 } }],
      [id, { locationHint: 'apac-ne', retry: { maxRetries: 10, timeoutMs: 60_000 } }],
    ])
  })

  it('rejects invalid retry fields before opening a Durable Object stub', async () => {
    const { call, ns } = fixture()
    const invalid = [
      null,
      [],
      false,
      ...[-1, 11, 0.5, '1', null].map((max_retries) => ({ max_retries })),
      ...[499, 60_001, 501.5, '500', null].map((timeout_ms) => ({ timeout_ms })),
    ]
    await Promise.all(
      invalid.map((retry) =>
        expect(call('get', { name: 'cart', retry })).rejects.toThrow(
          'Invalid Durable Object retry',
        ),
      ),
    )
    expect(ns.get).not.toHaveBeenCalled()
  })

  it('checks the format and delegates ID ownership to the namespace', async () => {
    const { call, ns } = fixture()
    await Promise.all(
      [null, text.slice(1), `${text}0`, 'z'.repeat(64)].map((value) =>
        expect(call('idFromString', { value })).rejects.toThrow('Invalid Durable Object ID'),
      ),
    )
    expect(ns.idFromString).not.toHaveBeenCalled()
    await expect(call('idFromString', { value: '0'.repeat(64) })).rejects.toThrow('wrong namespace')
    expect(await call('idFromString', { value: text })).toEqual(json({ id: 1, text }))
    expect(await call('newUniqueId', { jurisdiction: 'us' })).toEqual(json({ id: 2, text }))
    ns.newUniqueId.mockReturnValueOnce({ toString: () => 'invalid' })
    await expect(call('newUniqueId', {})).rejects.toThrow('Invalid Durable Object ID')
    await expect(call('stub', { id: 2, location_hint: 'unknown' })).rejects.toThrow('location hint')
    await expect(call('newUniqueId', { jurisdiction: 'unknown' })).rejects.toThrow('jurisdiction')
    expect(ns.get).not.toHaveBeenCalled()
  })

  it('does not promote arbitrary JS handles, ID handles or another invocation to RPC targets', async () => {
    const { ctx, call, stub } = fixture()
    const args = { id: 1, method: 'add' }
    await call('get', { name: 'legacy' })
    await expect(
      runDurableCall('durable.rpc', args, json([1, 2]), new Invocation(ctx.env)),
    ).rejects.toThrow('Unknown value')
    await expect(call('rpc', { ...args, ...ctx.save(stub) }, json([1, 2]))).rejects.toThrow('stub')
    await call('newUniqueId', {})
    await expect(call('rpc', { ...args, id: 3 }, json([1, 2]))).rejects.toThrow('stub')
    await expect(call('stub', { id: 1 })).rejects.toThrow('ID handle')
    expect(stub.count).toBe(0)
    await expect(call('get', { binding: 'constructor', name: 'obj' })).rejects.toThrow(
      MissingBinding,
    )
    await expect(
      runDurableCall(
        'durable.get',
        { binding, name: 'obj' },
        empty,
        new Invocation({ OBJECT: {} }),
      ),
    ).rejects.toThrow('namespace')
  })

  it('rejects paths, prototype and reserved names before lookup, and malformed positional arguments', async () => {
    const { call, stub } = fixture()
    await call('get', { name: 'orders' })
    const read = vi.fn<() => void>()
    Object.defineProperty(stub, 'constructor', { get: read })
    Object.setPrototypeOf(stub, { inherited: read })
    const denied = [
      'constructor',
      'inherited',
      '__proto__',
      'prototype',
      'toString',
      'valueOf',
      'bind',
      'call',
      'then',
      'dup',
      'fetch',
      'connect',
      'alarm',
      'a.b',
      'a[0]',
      '',
    ]
    await Promise.all(
      denied.map((method) =>
        expect(call('rpc', { id: 1, method }, json([]))).rejects.toThrow(
          'Invalid Durable Object method',
        ),
      ),
    )
    expect(read).not.toHaveBeenCalled()
    await expect(call('rpc', { id: 1, method: 'add' }, json({}))).rejects.toThrow('RPC arguments')
    await expect(call('rpc', { id: 1, method: 'add' }, Uint8Array.of(255))).rejects.toThrow(
      TypeError,
    )
    await expect(call('rpc', { id: 1, method: 'count' }, json([]))).rejects.toThrow('Missing')
    expect(stub.count).toBe(0)
  })
})

function storageFixture() {
  const values = new Map<string, unknown>()
  const trace: string[] = []
  const list = vi.fn<(options: unknown) => Iterable<[string, unknown]>>().mockReturnValue(values)
  const ctx = new Invocation({})
  ctx.durable = {
    id: { toString: () => text },
    storage: {
      kv: {
        list,
        get(key) {
          trace.push('get')
          return values.get(key)
        },
        put(key, value) {
          trace.push('put')
          values.set(key, structuredClone(value))
        },
        delete(key) {
          trace.push('delete')
          return values.delete(key)
        },
      },
      transactionSync(callback) {
        trace.push('begin')
        const result = callback()
        trace.push('commit')
        return result
      },
    },
  }
  const call = (op: string, args: Record<string, unknown> = {}, body: Uint8Array = empty) =>
    runDurableCall(`durable.storage.${op}`, { key: 'job', ...args }, body, ctx)
  return { call, values, trace, list }
}

describe('SQLite-backed Durable Object storage', () => {
  it('keeps the positive signed list limit in sync with Blood', () => {
    const lines = readFileSync(
      new URL('../pkg/workers/src/durable.blood', import.meta.url),
      'utf8',
    ).split('\n')
    expect(lines).toContain(`pub const DURABLE_LIST_MAX_LIMIT: u32 = ${DURABLE_LIST_MAX_LIMIT}u32`)
  })

  it('iterates a bounded key range without serializing the values', async () => {
    const { call, values, list, trace } = storageFixture()
    const opts = { prefix: 'a/', start_after: 'a/0', end: 'b', limit: 2, reverse: true }
    values.set('a/🍵', 1n)
    values.set('a/茶', new Uint8Array(65536))
    expect(await call('listKeys', opts)).toEqual(json([...values.keys()]))
    expect(list).toHaveBeenCalledExactlyOnceWith({
      prefix: 'a/',
      startAfter: 'a/0',
      end: 'b',
      limit: 2,
      reverse: true,
    })
    expect(trace).toEqual([])
    const from = { prefix: '', start: '', end: '', limit: 1, reverse: false }
    list.mockReturnValueOnce([])
    expect(await call('listKeys', from)).toEqual(json([]))
    expect(list).toHaveBeenLastCalledWith(from)
  })

  it('streams binary pairs from the list cursor without reading individual keys', async () => {
    const { call, list, trace, values } = storageFixture()
    const opts = { prefix: 'report/', limit: 2, reverse: true }
    values.set('report/茶', Uint8Array.of(1, 0, 255).buffer)
    values.set('report/a', empty)
    const data = await call('listEntries', opts)
    const reader = new WireReader(data)
    expect(reader.readStr()).toBe('report/茶')
    expect(reader.readBytes()).toEqual(Uint8Array.of(1, 0, 255))
    expect(reader.readStr()).toBe('report/a')
    expect(reader.readBytes()).toEqual(empty)
    expect(reader.readU32()).toBe(2)
    expect(reader.pos).toBe(data.length)
    expect(list).toHaveBeenCalledExactlyOnceWith(opts)
    expect(trace).toEqual([])
  })

  it('allows arbitrary metadata in key-only pages but requires binary entries', async () => {
    const { call, values } = storageFixture()
    const opts = { prefix: '', limit: 2, reverse: false }
    values.set('doc', { key: 'doc' })
    expect(await call('listKeys', opts)).toEqual(json(['doc']))
    await expect(call('listEntries', opts)).rejects.toThrow(TypeError)
    values.set('doc', undefined)
    await expect(call('listEntries', opts)).rejects.toThrow(TypeError)
  })

  it('rejects conflicting ranges before access and stops a cursor on excess keys', async () => {
    const { call, list } = storageFixture()
    const opts = { prefix: '', limit: 1, reverse: false }
    await Promise.all(
      [
        { start: '', start_after: '' },
        { start: 1 },
        { start_after: {} },
        { end: null },
        { prefix: null },
        { reverse: 0 },
        { limit: 0 },
        { limit: 1.1 },
        { limit: 2 ** 31 },
        { limit: 2 ** 32 },
      ].map(async (invalid) =>
        expect(call('listKeys', { ...opts, ...invalid })).rejects.toThrow(
          'Invalid Durable Object key range',
        ),
      ),
    )
    await expect(call('listKeys', opts, Uint8Array.of(1))).rejects.toThrow(TypeError)
    expect(list).not.toHaveBeenCalled()
    const closed = vi.fn<() => void>()
    function* entries(): Iterable<[string, unknown]> {
      try {
        yield ['a', null]
        yield ['b', null]
        throw new Error('Read past the excess key')
      } finally {
        closed()
      }
    }
    list.mockReturnValueOnce(entries())
    await expect(call('listKeys', opts)).rejects.toThrow('Invalid Durable Object key page')
    expect(closed).toHaveBeenCalledOnce()
  })

  it('distinguishes missing, empty and arbitrary bytes and reports repeated deletion', async () => {
    const { call, values } = storageFixture()
    expect(await call('get')).toEqual(Uint8Array.of(0))
    expect(await call('put')).toEqual(json(true))
    expect(await call('get')).toEqual(Uint8Array.of(1))
    const bytes = Uint8Array.of(0, 255, 1, 0)
    const view = Uint8Array.of(1, ...bytes, 2).subarray(1, -1)
    expect(await call('put', {}, view)).toEqual(json(true))
    view.fill(0)
    expect(values.get('job')).toHaveProperty('buffer.byteLength', bytes.length)
    expect(await call('get')).toEqual(Uint8Array.of(...bytes, 1))
    values.set('job/茶', bytes.buffer)
    expect(await call('get', { key: 'job/茶' })).toEqual(Uint8Array.of(...bytes, 1))
    expect(await call('delete')).toEqual(json(true))
    expect(await call('delete')).toEqual(json(false))
    expect(values.size).toBe(1)
  })

  it('applies mixed writes under one lock without retaining adjacent values', async () => {
    const { call, values, trace } = storageFixture()
    const writes = [
      { key: 'a', value_len: 1 },
      { key: 'a', value_len: null },
      { key: 'a', value_len: null },
      { key: 'b', value_len: 0 },
      { key: 'a', value_len: 2 },
    ]
    expect(await call('writeMany', { writes }, Uint8Array.of(0, 1, 2))).toEqual(json(1))
    expect(trace).toEqual(['begin', 'put', 'delete', 'delete', 'put', 'put', 'commit'])
    expect(values.get('a')).toEqual(Uint8Array.of(1, 2))
    expect(values.get('a')).toHaveProperty('buffer.byteLength', 2)
    expect(values.get('b')).toEqual(new Uint8Array())
    expect(values.get('b')).toHaveProperty('buffer.byteLength', 0)
  })

  it.each([
    { writes: null },
    { writes: {} },
    { writes: [{ key: 4, value_len: 1 }] },
    { writes: [{ key: 'a' }] },
    { writes: [{ key: 'a', value_len: -1 }] },
    { writes: [{ key: 'a', value_len: 0 }] },
    { writes: [{ key: 'a', value_len: 2 }] },
  ])('rejects malformed writes before entering a transaction %j', async ({ writes }) => {
    const { call, trace } = storageFixture()
    await expect(call('writeMany', { writes }, Uint8Array.of(1))).rejects.toThrow(TypeError)
    expect(trace).toEqual([])
  })

  it('reads each distinct key once and frames every requested position', async () => {
    const { call, trace, values } = storageFixture()
    values.set('茶', Uint8Array.of(255, 0).buffer)
    values.set('empty', empty)
    const keys = ['茶', 'missing', 'empty', '茶', 'missing']
    expect(await call('getMany', { keys })).toEqual(
      Uint8Array.of(1, 2, 0, 0, 0, 255, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0, 0, 0, 255, 0, 0),
    )
    expect(trace).toEqual(['get', 'get', 'get'])
  })

  it('validates the complete request before reading and rejects non-binary values', async () => {
    const { call, trace, values } = storageFixture()
    await expect(call('getMany', { keys: ['job', 1] })).rejects.toThrow(TypeError)
    await expect(call('getMany', { keys: ['job'] }, Uint8Array.of(1))).rejects.toThrow(TypeError)
    expect(trace).toEqual([])
    values.set('job', 'text')
    await expect(call('getMany', { keys: ['job'] })).rejects.toThrow(TypeError)
  })

  it('compares every byte and stores only the replacement inside one synchronous transaction', async () => {
    const { call, trace, values } = storageFixture()
    values.set('job', Uint8Array.of(0xff, 0x01))
    const args = { expected_len: 2, replacement_len: 1 }
    expect(await call('exchange', args, Uint8Array.of(0xff, 0x02, 5))).toEqual(json(false))
    expect(trace.splice(0)).toEqual(['begin', 'get', 'commit'])
    expect(await call('exchange', args, Buffer.from([0xff, 0x01, 5]))).toEqual(json(true))
    expect(trace.splice(0)).toEqual(['begin', 'get', 'put', 'commit'])
    const stored = values.get('job')
    expect(stored).toEqual(Uint8Array.of(5))
    expect(stored).toHaveProperty('buffer.byteLength', 1)
    expect(
      await call('exchange', { expected_len: 1, replacement_len: null }, Uint8Array.of(5)),
    ).toEqual(json(true))
    expect(trace).toEqual(['begin', 'get', 'delete', 'commit'])
    expect(values.has('job')).toBe(false)
  })

  it('compares all keys before applying a batch inside one transaction', async () => {
    const { call, trace, values } = storageFixture()
    const changes = [
      { key: 'first', expected_len: 1, replacement_len: 2 },
      { key: 'new', expected_len: null, replacement_len: 0 },
      { key: 'last', expected_len: 2, replacement_len: null },
    ]
    values.set('first', Uint8Array.of(1))
    values.set('last', Uint8Array.of(3, 4))
    const attempt = (last: number) =>
      call('exchangeMany', { changes }, Uint8Array.of(1, 0, 2, 3, last))
    expect(await attempt(5)).toEqual(json(false))
    expect(trace.splice(0)).toEqual(['begin', 'get', 'get', 'get', 'commit'])
    expect(values.size).toBe(2)
    expect(await attempt(4)).toEqual(json(true))
    expect(trace).toEqual(['begin', 'get', 'get', 'get', 'put', 'put', 'delete', 'commit'])
    expect(values.get('first')).toEqual(Uint8Array.of(0, 2))
    expect(values.get('first')).toHaveProperty('buffer.byteLength', 2)
    expect(values.get('new')).toEqual(empty)
    expect(values.has('last')).toBe(false)
  })

  it('validates all lengths and keys before starting a transaction', async () => {
    const { call, trace } = storageFixture()
    const change = { key: 'first', expected_len: null, replacement_len: 0 }
    const invalid = [
      [change, change],
      [change, { ...change, key: 'second', replacement_len: 1 }],
      [change, { ...change, key: 1 }],
    ]
    await Promise.all(
      invalid.map((changes) =>
        expect(call('exchangeMany', { changes })).rejects.toThrow(TypeError),
      ),
    )
    expect(trace).toEqual([])
  })

  it('exchanges absence and zero-length values independently', async () => {
    const { call, values } = storageFixture()
    const exchange = (expected_len: number | null, replacement_len: number | null) =>
      call('exchange', { expected_len, replacement_len })
    expect(await exchange(null, null)).toEqual(json(true))
    expect(await exchange(0, null)).toEqual(json(false))
    expect(await exchange(null, 0)).toEqual(json(true))
    expect(await exchange(null, 0)).toEqual(json(false))
    expect(await exchange(0, 0)).toEqual(json(true))
    expect(values.get('job')).toEqual(empty)
    expect(await exchange(0, null)).toEqual(json(true))
    expect(values.size).toBe(0)
  })

  it.each([-1, 1.25, 2 ** 53, undefined, '0', 1])(
    'rejects invalid or inconsistent exchange lengths (%s) before touching storage',
    async (bad) => {
      const { call, trace } = storageFixture()
      await expect(call('exchange', { expected_len: bad, replacement_len: null })).rejects.toThrow(
        TypeError,
      )
      await expect(call('exchange', { expected_len: null, replacement_len: bad })).rejects.toThrow(
        TypeError,
      )
      expect(trace).toEqual([])
    },
  )

  it('rejects malformed keys and unexpected payloads before touching storage', async () => {
    const { call, trace } = storageFixture()
    await expect(
      call('exchange', { expected_len: 0, replacement_len: 0 }, Uint8Array.of(0)),
    ).rejects.toThrow(TypeError)
    await expect(call('put', { key: 3 })).rejects.toThrow(TypeError)
    await expect(call('delete', {}, Uint8Array.of(0))).rejects.toThrow(TypeError)
    await expect(call('get', {}, Uint8Array.of(0))).rejects.toThrow(TypeError)
    expect(trace).toEqual([])
  })

  it('requires object state and refuses to compare unrelated structured values as bytes', async () => {
    const { call, values } = storageFixture()
    const other = { version: 1 }
    values.set('job', other)
    await expect(call('get')).rejects.toThrow(TypeError)
    await expect(call('exchange', { expected_len: null, replacement_len: 0 })).rejects.toThrow(
      TypeError,
    )
    expect(values.get('job')).toBe(other)
    const ctx = new Invocation({ storage: values })
    await expect(runDurableCall('durable.storage.get', { key: 'job' }, empty, ctx)).rejects.toThrow(
      MissingBinding,
    )
  })
})

describe('Durable Object storage sync and database size', () => {
  const id = { toString: () => text }

  it('waits for pending writes and propagates a failed sync without retrying', async () => {
    const ctx = new Invocation({})
    const pending = Promise.withResolvers<void>()
    const sync = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('write failed'))
    ctx.durable = { id, storage: { sync } }
    const result = runDurableCall('durable.storage.sync', {}, empty, ctx)
    await Promise.resolve()
    expect(await Promise.race([result, Promise.resolve('waiting')])).toBe('waiting')
    pending.resolve()
    expect(await result).toEqual(empty)
    await expect(runDurableCall('durable.storage.sync', {}, empty, ctx)).rejects.toThrow(
      'write failed',
    )
    expect(sync.mock.contexts).toEqual([ctx.durable.storage, ctx.durable.storage])
  })

  it.each([0, 2 ** 33, Number.MAX_SAFE_INTEGER])(
    'returns exactly %i bytes without SQL',
    async (databaseSize) => {
      const ctx = new Invocation({})
      const exec = vi.fn<() => never>()
      ctx.durable = { id, storage: { sql: { databaseSize, exec } } }
      expect(await runDurableCall('durable.storage.databaseSize', {}, empty, ctx)).toEqual(
        json(databaseSize),
      )
      expect(exec).not.toHaveBeenCalled()
    },
  )

  it.each([-1, 1.25, 2 ** 53])('rejects invalid database sizes %s', async (databaseSize) => {
    const ctx = new Invocation({})
    ctx.durable = { id, storage: { sql: { databaseSize, exec: vi.fn<() => never>() } } }
    await expect(runDurableCall('durable.storage.databaseSize', {}, empty, ctx)).rejects.toThrow(
      TypeError,
    )
  })

  it.each(['sync', 'databaseSize'])('requires active storage for %s', async (method) => {
    const op = `durable.storage.${method}`
    const ctx = new Invocation({})
    await expect(runDurableCall(op, {}, empty, ctx)).rejects.toThrow(MissingBinding)
    await expect(runDurableCall(op, {}, Uint8Array.of(0), ctx)).rejects.toThrow(TypeError)
  })
})

const currentBookmark = (ctx: Invocation) =>
  runDurableCall('durable.bookmark.current', {}, empty, ctx)
const lookupBookmark = (ctx: Invocation, time_ms: unknown) =>
  runDurableCall('durable.bookmark.forTime', { time_ms }, empty, ctx)

describe('Durable Object bookmarks', () => {
  const id = { toString: () => text }
  it('distinguishes now from epoch zero and preserves the storage receiver', async () => {
    const ctx = new Invocation({})
    ctx.durable = {
      id,
      storage: {
        getCurrentBookmark() {
          expect(this).toBe(ctx.durable?.storage)
          return Promise.resolve('abc-DEF')
        },
        getBookmarkForTime(time) {
          expect(this).toBe(ctx.durable?.storage)
          return Promise.resolve('time-' + String(time))
        },
      },
    }
    expect(await currentBookmark(ctx)).toEqual(json('abc-DEF'))
    expect(await lookupBookmark(ctx, 0)).toEqual(json('time-0'))
    expect(await lookupBookmark(ctx, 1_777_777_777_777)).toEqual(json('time-1777777777777'))
  })

  it('checks timestamps and request bodies before querying storage', async () => {
    const ctx = new Invocation({})
    const getBookmarkForTime = vi.fn<(time: number) => Promise<string>>()
    ctx.durable = { id, storage: { getBookmarkForTime } }
    const invalid = [null, undefined, '0', 3.5, Number.NaN, -Infinity, 8_640_000_000_000_001]
    await Promise.all(
      invalid.map((time) => expect(lookupBookmark(ctx, time)).rejects.toThrow(TypeError)),
    )
    await expect(
      runDurableCall('durable.bookmark.forTime', { time_ms: 1 }, Uint8Array.of(1), ctx),
    ).rejects.toThrow(TypeError)
    expect(getBookmarkForTime).not.toHaveBeenCalled()
    await expect(currentBookmark(ctx)).rejects.toThrow(MissingBinding)
    await expect(lookupBookmark(new Invocation({}), 0)).rejects.toThrow(MissingBinding)
  })

  it('rejects malformed results and propagates a retention error', async () => {
    const ctx = new Invocation({})
    const error = new Error('time outside retention period')
    const getCurrentBookmark = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('  ')
      .mockResolvedValueOnce('\ud800')
    ctx.durable = {
      id,
      storage: { getCurrentBookmark, getBookmarkForTime: () => Promise.reject(error) },
    }
    await expect(currentBookmark(ctx)).rejects.toThrow(TypeError)
    await expect(currentBookmark(ctx)).rejects.toThrow(TypeError)
    await expect(lookupBookmark(ctx, 1)).rejects.toBe(error)
  })
})

describe('Durable Object alarm storage', () => {
  it('distinguishes missing metadata, an initial delivery and a retry', () => {
    expect(encodeDurableAlarm(undefined)).toEqual(json(null))
    expect(encodeDurableAlarm({ isRetry: false, retryCount: 0 })).toEqual(
      json({ retry_count: 0, is_retry: false, scheduled_time_ms: null }),
    )
    expect(
      encodeDurableAlarm({ isRetry: true, retryCount: 3, scheduledTime: 4_102_444_800_123 }),
    ).toEqual(json({ retry_count: 3, is_retry: true, scheduled_time_ms: 4_102_444_800_123 }))
  })

  it.each([-1, 1.5, Number.NaN, 0x100000000])(
    'rejects invalid alarm retry count %s',
    (retryCount) => {
      expect(() => encodeDurableAlarm({ isRetry: true, retryCount })).toThrow(TypeError)
    },
  )

  it('rejects an imprecise alarm delivery time', () => {
    expect(() =>
      encodeDurableAlarm({ isRetry: false, retryCount: 0, scheduledTime: 2 ** 53 }),
    ).toThrow(TypeError)
  })

  it('preserves milliseconds and replaces or deletes a single pending alarm', async () => {
    const ctx = new Invocation({})
    let time: number | null = null
    ctx.durable = {
      id: { toString: () => text },
      storage: {
        getAlarm: () => Promise.resolve(time),
        setAlarm(value) {
          time = value
          return Promise.resolve()
        },
        deleteAlarm() {
          time = null
          return Promise.resolve()
        },
      },
    }
    const get = () => runDurableCall('durable.alarm.get', {}, empty, ctx)
    const set = (time_ms: number) => runDurableCall('durable.alarm.set', { time_ms }, empty, ctx)
    expect(await get()).toEqual(json(null))
    expect(await set(1)).toEqual(json(true))
    expect(await get()).toEqual(json(1))
    expect(await set(9_223_372_036_854)).toEqual(json(true))
    expect(await get()).toEqual(json(9_223_372_036_854))
    expect(await runDurableCall('durable.alarm.delete', {}, empty, ctx)).toEqual(json(true))
    expect(await get()).toEqual(json(null))
  })

  it.each([-1, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 9_223_372_036_855, 2 ** 53])(
    'rejects an unrepresentable time of %s in both directions',
    async (time_ms) => {
      const ctx = new Invocation({})
      const setAlarm = vi.fn<() => Promise<void>>()
      ctx.durable = {
        id: { toString: () => text },
        storage: { setAlarm, getAlarm: () => Promise.resolve(time_ms) },
      }
      await expect(runDurableCall('durable.alarm.set', { time_ms }, empty, ctx)).rejects.toThrow(
        TypeError,
      )
      await expect(runDurableCall('durable.alarm.get', {}, empty, ctx)).rejects.toThrow(TypeError)
      expect(setAlarm).not.toHaveBeenCalled()
    },
  )

  it('propagates storage errors and rejects unavailable or malformed alarm calls', async () => {
    const ctx = new Invocation({})
    const cancel = () => runDurableCall('durable.alarm.delete', {}, empty, ctx)
    await expect(cancel()).rejects.toThrow(MissingBinding)
    const deleteAlarm = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('offline'))
    ctx.durable = { id: { toString: () => text }, storage: { deleteAlarm } }
    await expect(runDurableCall('durable.alarm.delete', {}, Uint8Array.of(1), ctx)).rejects.toThrow(
      TypeError,
    )
    expect(deleteAlarm).not.toHaveBeenCalled()
    await expect(cancel()).rejects.toThrow('offline')
    expect(deleteAlarm).toHaveBeenCalledOnce()
  })
})

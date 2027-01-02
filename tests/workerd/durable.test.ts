import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  reset,
} from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { runDurableCall } from '../../js/durable.ts'
import { createDurableObjectFetch, createWorker } from '../../js/worker.ts'
import mod from './app.wasm'
import { Invocation, json } from '../../js/invocation.ts'
import { WebSocketConnection } from '../../js/websocket.ts'

afterEach(reset)

function change(key: string, expected: number[] | null, replacement: number[] | null) {
  return { key, expected, replacement }
}

async function describeJob(query: string): Promise<unknown> {
  const response = await exports.default.fetch(`https://app/job?${query}`)
  expect(response.status).toBe(200)
  return response.json()
}

describe('Durable Object storage and RPC', () => {
  it('syncs storage and reads the SQLite size without running a query', async () => {
    const stub = exports.JobObject.getByName('size')
    const expected = await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put('payload', new Uint8Array(32_768))
      return state.storage.sql.databaseSize
    })
    expect(expected).toBeGreaterThan(0)
    const response = await stub.fetch('https://object/job/size')
    expect(response.status).toBe(200)
    expect(await response.json()).toBe(expected)
  })

  it('returns ordered SQLite bookmarks across eviction', async () => {
    const stub = exports.JobObject.getByName('bookmarks')
    const current = async () => {
      const response = await stub.fetch('https://object/job/bookmark')
      expect(response.status).toBe(200)
      return response.text()
    }
    const first = await current()
    expect(first.length).toBeGreaterThan(0)
    await evictDurableObject(stub)
    const second = await current()
    expect(first < second).toBe(true)
  })

  it('looks up a timestamp through Wasm and preserves an opaque bookmark', async () => {
    const fetchObject = createDurableObjectFetch(mod)
    const id = exports.JobObject.idFromName('history')
    const at = '2026-11-29T01:02:03.456789Z'
    const url = 'https://object/job/bookmark?at=' + at
    const timestamps: number[] = []
    const storage = {
      getBookmarkForTime(timestamp: number) {
        timestamps.push(timestamp)
        return Promise.resolve('0000-AB-CD')
      },
    }
    const response = await fetchObject(new Request(url), {}, { id, storage })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('0000-AB-CD')
    expect(timestamps).toEqual([Date.parse(at)])
    const missing = await fetchObject(new Request(url), {}, { id })
    expect(missing.status).toBe(503)
  })

  it('uses the configured retry window when opening a stub for RPC from Wasm', async () => {
    const calls: unknown[] = []
    const JOB_OBJECT = {
      idFromName: (name: string) => exports.JobObject.idFromName(name),
      get(...args: Parameters<typeof exports.JobObject.get>) {
        calls.push(args[1])
        return exports.JobObject.get(...args)
      },
    }
    const response = await createWorker(mod).fetch(new Request('https://app/job?name=cart'), {
      JOB_OBJECT,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      id: exports.JobObject.idFromName('cart').toString(),
      task: 'inspect',
    })
    expect(calls).toEqual([{ retry: { maxRetries: 1, timeoutMs: 2000 } }])
  })

  it('routes typed RPC and fetch to named, restored and unique Durable Objects', async () => {
    const url = 'https://app/job?'
    const call = (query: string) => exports.default.fetch(url + query)
    const named = exports.JobObject.idFromName('abc').toString()
    const description = await call('name=abc&task=publish')
    expect(description.status).toBe(200)
    expect(description.headers.get('cache-control')).toBe('no-store')
    expect(await description.json()).toEqual({
      id: named,
      task: 'publish',
    })
    expect(await (await call(`id=${named}&fetch`)).text()).toBe(named)
    const unique = await (await call('fetch')).text()
    expect(unique).toMatch(/^[0-9a-f]{64}$/)
    expect(unique).not.toBe(named)
    expect(await (await call(`id=${unique}`)).json()).toEqual({ id: unique, task: 'inspect' })
    expect((await call('id=invalid')).status).toBe(500)
    expect((await call(`id=${'0'.repeat(64)}`)).status).toBe(500)
  })

  it('reads the active object alarm over Blood RPC after eviction', async () => {
    const name = 'rpc-alarm'
    const id = exports.JobObject.idFromName(name).toString()
    const at = Date.now() + 3_600_000
    const url = `https://app/job/alarm?name=${name}`
    expect((await exports.default.fetch(url, { method: 'PUT', body: String(at) })).status).toBe(204)
    await evictDurableObject(exports.JobObject.getByName(name))
    expect(await describeJob(`id=${id}`)).toEqual({ id, task: 'inspect', scheduled_time_ms: at })
    expect(await describeJob('name=rpc-other')).toEqual({
      id: exports.JobObject.idFromName('rpc-other').toString(),
      task: 'inspect',
    })
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect(await describeJob(`name=${name}`)).toEqual({ id, task: 'inspect' })
  })

  it('dispatches object HTTP requests to Blood with isolated identities', async () => {
    const names = ['blue', 'green', 'blue', 'orange']
    const replies = await Promise.all(
      names.map(async (name) => {
        const stub = exports.JobObject.getByName(name)
        const response = await stub.fetch('https://object/job?id=spoofed')
        expect(response.status).toBe(200)
        return response.text()
      }),
    )
    expect(replies).toEqual(names.map((name) => exports.JobObject.idFromName(name).toString()))
    const stub = exports.JobObject.getByName('blue')
    const head = await stub.fetch('https://object/job', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect((await stub.fetch('https://object/audit/key')).status).toBe(404)
    expect((await stub.fetch('https://object/job', { method: 'POST' })).status).toBe(405)
  })

  it('lists SQLite keys in UTF-8 byte order within the original bounds in both directions', async () => {
    await runInDurableObject(
      exports.JobObject.getByName('key-ranges'),
      async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const keys = ['a', 'a\0b', 'a/', 'a/0', 'a/茶', 'a/\uE000', 'a/🍵', 'b']
        for (const key of keys.toReversed()) state.storage.kv.put(key, { key })
        const list = (args: Record<string, unknown>) =>
          runDurableCall(
            'durable.storage.listKeys',
            { prefix: '', limit: 10, reverse: false, ...args },
            new Uint8Array(),
            invocation,
          )
        expect(await list({})).toEqual(json(keys))
        expect(await list({ limit: 2 ** 31 - 1 })).toEqual(json(keys))
        expect(() => [...state.storage.kv.list({ limit: 2 ** 31 })]).toThrow(TypeError)
        expect(await list({ start: 'a', end: 'a/' })).toEqual(json(['a', 'a\0b']))
        expect(await list({ start_after: 'a', end: 'a/' })).toEqual(json(['a\0b']))
        expect(
          await list({ prefix: 'a/', start_after: 'a/0', end: 'a/🍵', reverse: true }),
        ).toEqual(json(['a/\uE000', 'a/茶']))
        expect(await list({ prefix: 'a/', limit: 2, reverse: true })).toEqual(
          json(['a/🍵', 'a/\uE000']),
        )
      },
    )
  })

  it('pages through bounded entries with their bytes in both directions through Wasm', async () => {
    const stub = exports.JobObject.getByName('entries')
    const report = Uint8Array.from({ length: 5120 }, (_, i) => i % 251)
    await runInDurableObject(stub, (_instance, state) => {
      const { kv } = state.storage
      kv.put('result/a/茶', new Uint8Array())
      kv.put('result/a/🍵', Uint8Array.of(255, 0))
      kv.put('result/a/1', report.buffer)
      kv.put('result/b', { version: 2 })
    })
    const read = async (query: string): Promise<unknown> => {
      const response = await stub.fetch(`https://object/job/entries?${query}`)
      expect(response.status).toBe(200)
      return response.json()
    }
    const first = { key: 'result/a/1', value: [...report] }
    const middle = { key: 'result/a/茶', value: [] }
    const last = { key: 'result/a/🍵', value: [255, 0] }
    expect(await read('prefix=a/')).toEqual([[first, middle], [last], null])
    expect(await read('prefix=a/&reverse=1')).toEqual([[last, middle], [first], null])
    expect(await read('prefix=a/&cursor=a/1')).toEqual([[middle, last], null, null])
    expect(await read('prefix=a/&reverse=1&cursor=a/🍵')).toEqual([[middle, first], null, null])
    expect(await read('prefix=a/&cursor=a/🍵')).toEqual([null, null, null])
  })

  it('returns an ordered binary snapshot through the Wasm bridge after eviction', async () => {
    const stub = exports.JobObject.getByName('snapshot')
    const report = Uint8Array.from({ length: 8192 }, (_, i) => i % 256)
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put('report', report.buffer)
      state.storage.kv.put('empty', new Uint8Array())
      state.storage.kv.put('茶', Uint8Array.of(0, 255))
    })
    await evictDurableObject(stub)
    const read = async (keys: string[]): Promise<unknown> => {
      const res = await stub.fetch('https://object/job/snapshot', {
        method: 'POST',
        body: JSON.stringify(keys),
      })
      expect(res.status).toBe(200)
      return res.json()
    }
    expect(await read([])).toEqual([])
    expect(await read(['茶', 'pending', 'report', 'empty', '茶'])).toEqual([
      [0, 255],
      null,
      [...report],
      [],
      [0, 255],
    ])
  })

  it('reads UTF-8 and typed jobs from one SQLite snapshot in request order', async () => {
    const stub = exports.JobObject.getByName('typed-snapshot')
    const job = { task: '🍵茶'.repeat(750) }
    const raw = JSON.stringify(job)
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put('job', new TextEncoder().encode(raw))
      state.storage.kv.put('empty', new Uint8Array())
      state.storage.kv.put('invalid', Uint8Array.of(0xff))
    })
    await evictDurableObject(stub)
    const read = (format: 'text' | 'jobs', keys: string[]) =>
      stub.fetch('https://object/job/snapshot?' + format, {
        method: 'POST',
        body: JSON.stringify(keys),
      })
    const text = await read('text', ['job', 'empty', 'missing', 'job'])
    expect(await text.json()).toEqual([raw, '', null, raw])
    const jobs = await read('jobs', ['missing', 'job', 'job'])
    expect(await jobs.json()).toEqual([null, job, job])
    expect(await (await read('jobs', ['empty', 'invalid'])).text()).toBe('invalid job')
    expect(await (await read('jobs', ['invalid', 'empty'])).text()).toBe('invalid text')
  })

  it('accepts a single winning commit across keys and cannot leak a stale update', async () => {
    const stub = exports.JobObject.getByName('commit')
    const commit = (changes: unknown[]) =>
      stub.fetch('https://object/job/commit', { method: 'POST', body: JSON.stringify(changes) })
    const contenders = [1, 2, 3, 4]
    const results = await Promise.all(
      contenders.map(async (id) => {
        const res = await commit([change('result', null, [id]), change('茶', null, [255, id])])
        expect(res.status).toBe(200)
        return (await res.json()) === true ? id : null
      }),
    )
    const winners = results.filter((id) => id !== null)
    expect(winners).toHaveLength(1)
    const [winner] = winners
    const stale = await commit([change('result', [winner], []), change('茶', null, null)])
    expect(await stale.json()).toBe(false)
    const duplicate = await commit([change('茶', [255, winner], null), change('茶', null, [])])
    expect(duplicate.status).toBe(400)
    expect(await duplicate.text()).toContain('茶')
    await evictDurableObject(stub)
    const updated = await commit([
      change('茶', [255, winner], null),
      change('result', [winner], []),
    ])
    expect(await updated.json()).toBe(true)
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get('result')).toEqual(new Uint8Array())
      expect(state.storage.kv.get('茶')).toBeUndefined()
    })
  })

  it('applies mixed writes in order and persists only the last value of each key', async () => {
    const stub = exports.JobObject.getByName('writes')
    const apply = async (writes: unknown[]) => {
      const response = await stub.fetch('https://object/job/writes', {
        method: 'POST',
        body: JSON.stringify(writes),
      })
      expect(response.status).toBe(200)
      const result: unknown = await response.json()
      return result
    }
    expect(await apply([])).toEqual({ deleted: 0 })
    expect(
      await apply([
        { op: 'put', key: '茶', value: [1] },
        { op: 'put', key: 'empty', value: [] },
        { op: 'delete', key: '茶' },
        { op: 'delete', key: '茶' },
        { op: 'put', key: '茶', value: [0, 255, 0] },
        { op: 'put', key: 'remove', value: [2] },
      ]),
    ).toEqual({ deleted: 1 })
    expect(await apply([{ op: 'delete', key: 'remove' }])).toEqual({ deleted: 1 })
    await evictDurableObject(stub)
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get('茶')).toEqual(Uint8Array.of(0, 255, 0))
      expect(state.storage.kv.get('empty')).toEqual(new Uint8Array())
      expect(state.storage.kv.get('remove')).toBeUndefined()
    })
  })

  it('rolls back earlier writes when storage throws midway through a commit', async () => {
    await runInDurableObject(exports.JobObject.getByName('rollback'), async (_instance, state) => {
      const { kv } = state.storage
      const invocation = new Invocation({})
      invocation.durable = {
        id: state.id,
        storage: {
          transactionSync: (run) => state.storage.transactionSync(run),
          kv: {
            get: (key) => kv.get(key),
            delete: (key) => kv.delete(key),
            put(key, value) {
              if (key === 'second') throw new Error('second write failed')
              kv.put(key, value)
            },
          },
        },
      }
      const changes = ['first', 'second'].map((key) => ({
        key,
        expected_len: null,
        replacement_len: 1,
      }))
      await expect(
        runDurableCall(
          'durable.storage.exchangeMany',
          { changes },
          Uint8Array.of(1, 2),
          invocation,
        ),
      ).rejects.toThrow('second write failed')
      expect(kv.get('first')).toBeUndefined()
      expect(kv.get('second')).toBeUndefined()
      kv.put('existing', Uint8Array.of(42))
      const writes = [
        { key: 'existing', value_len: null },
        { key: 'first', value_len: 1 },
        { key: 'second', value_len: 1 },
      ]
      await expect(
        runDurableCall('durable.storage.writeMany', { writes }, Uint8Array.of(1, 2), invocation),
      ).rejects.toThrow('second write failed')
      expect(kv.get('existing')).toEqual(Uint8Array.of(42))
      expect(kv.get('first')).toBeUndefined()
      expect(kv.get('second')).toBeUndefined()
    })
  })

  it('replaces a pending alarm, records one forced delivery and respects cancellation', async () => {
    const url = 'https://app/job/alarm?name=timer'
    const stub = exports.JobObject.getByName('timer')
    const set = (time: number) => exports.default.fetch(url, { method: 'PUT', body: String(time) })
    const get = async (): Promise<unknown> => (await exports.default.fetch(url)).json()
    const at = Date.now() + 3_600_000
    expect(await get()).toEqual({ scheduled_time_ms: null, last: null })
    expect((await set(at)).status).toBe(204)
    expect((await set(at + 123)).status).toBe(204)
    expect(await get()).toEqual({ scheduled_time_ms: at + 123, last: null })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(false)
    expect(await get()).toEqual({ scheduled_time_ms: null, last: { info: null } })
    expect((await set(at)).status).toBe(204)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect(await runDurableObjectAlarm(stub)).toBe(false)
    expect(await get()).toEqual({ scheduled_time_ms: null, last: { info: null } })
  })

  it('round-trips the last whole millisecond within the signed nanosecond range', async () => {
    const url = 'https://app/job/alarm?name=last'
    const time = 9_223_372_036_854
    try {
      const result = await exports.default.fetch(url, { method: 'PUT', body: String(time) })
      expect(result.status).toBe(204)
      expect(await (await exports.default.fetch(url)).json()).toEqual({
        scheduled_time_ms: time,
        last: null,
      })
    } finally {
      await exports.default.fetch(url, { method: 'DELETE' })
    }
  })

  it.each([
    '-1',
    '0',
    '1.25',
    '9223372036855',
    '9007199254740991',
    '9007199254740992',
    '0 true',
    'null',
  ])('leaves the object unscheduled for malformed time %s', async (body) => {
    const url = 'https://app/job/alarm?name=invalid'
    const result = await exports.default.fetch(url, { method: 'PUT', body })
    expect(result.status).toBe(400)
    expect(await (await exports.default.fetch(url)).json()).toEqual({
      scheduled_time_ms: null,
      last: null,
    })
  })

  it('admits exactly one of eight concurrent conditional result writers', async () => {
    const url = 'https://app/job/result?name=race'
    const candidates = Array.from({ length: 8 }, (_, i) => Uint8Array.of(0, i, 255))
    const results = await Promise.all(
      candidates.map(async (body) => {
        const response = await exports.default.fetch(url, {
          method: 'PUT',
          headers: { 'If-None-Match': '*' },
          body,
        })
        await response.arrayBuffer()
        return response.status
      }),
    )
    expect(results.filter((status) => status === 201)).toHaveLength(1)
    expect(results.filter((status) => status === 412)).toHaveLength(7)
    const winner = await exports.default.fetch(url)
    expect(winner.status).toBe(200)
    expect(new Uint8Array(await winner.arrayBuffer())).toEqual(candidates[results.indexOf(201)])
  })

  it('paginates named results without exposing alarm keys, default results or other objects', async () => {
    const list = 'https://app/job/results?name=index'
    const base = 'https://app/job/result?name=index'
    const stub = exports.JobObject.getByName('index')
    const first = Array.from({ length: 19 }, (_, i) => `report-${100 + i}`)
    await runInDurableObject(stub, (_instance, state) => {
      const { kv } = state.storage
      kv.put('alarm', { counter: 3 })
      kv.put('result', new Uint8Array())
      kv.put('result/other', new Uint8Array())
      for (const key of first) kv.put(`result/${key}`, new Uint8Array())
    })
    const middle = 'report-茶 +&/#'
    const last = 'report-🍵'
    const item = (key: string) => `${base}&key=${encodeURIComponent(key)}`
    const put = (key: string) =>
      exports.default.fetch(item(key), {
        method: 'PUT',
        body: key,
        headers: { 'If-None-Match': '*' },
      })
    expect((await put(middle)).status).toBe(201)
    expect((await put(last)).status).toBe(201)
    expect((await put(middle)).status).toBe(412)
    await evictDurableObject(stub)
    const stored = await exports.default.fetch(item(middle))
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(new TextEncoder().encode(middle))
    const page = async (query = ''): Promise<unknown> =>
      (await exports.default.fetch(`${list}&prefix=report-${query}`)).json()
    expect(await page()).toEqual({ keys: [...first, middle], cursor: middle })
    expect(await page('&reverse=1')).toEqual({
      keys: [last, middle, ...first.slice(1).toReversed()],
      cursor: first[1],
    })
    expect(await page(`&reverse=1&cursor=${first[1]}`)).toEqual({ keys: [first[0]], cursor: null })
    expect((await exports.default.fetch(item(middle), { method: 'DELETE' })).status).toBe(204)
    expect(await page(`&cursor=${encodeURIComponent(middle)}`)).toEqual({
      keys: [last],
      cursor: null,
    })
    expect(await page()).toEqual({ keys: [...first, last], cursor: null })
    const response = await exports.default.fetch(list)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ keys: ['other', ...first], cursor: first[18] })
    expect(
      await (await exports.default.fetch('https://app/job/results?name=other')).json(),
    ).toEqual({
      keys: [],
      cursor: null,
    })
  })

  it.each(['cursor=', 'reverse=2', 'prefix=x&cursor=y', 'prefix=a&prefix=b', 'cursor=%ff'])(
    'rejects an invalid result range %s',
    async (query) => {
      const url = `https://app/job/results?name=empty&${query}`
      expect((await exports.default.fetch(url)).status).toBe(400)
    },
  )

  it('rejects repeated and empty result keys before changing the default result', async () => {
    const url = 'https://app/job/result?name=empty'
    const put = (query: string) =>
      exports.default.fetch(`${url}&${query}`, { method: 'PUT', body: 'bad' })
    expect((await put('key=')).status).toBe(400)
    expect((await put('key=a&%6Bey=b')).status).toBe(400)
    expect((await exports.default.fetch(url)).status).toBe(404)
    expect(
      (await exports.default.fetch('https://app/job/results?name=empty', { method: 'POST' }))
        .status,
    ).toBe(405)
  })

  it('persists large and empty results across object requests and isolates decoded names', async () => {
    const url = 'https://app/job/result?name=%E8%8C%B6%2B1'
    const other = 'https://app/job/result?name=%E8%8C%B6+1'
    const body = Uint8Array.from({ length: 65_537 }, (_, i) => i % 251)
    expect((await exports.default.fetch(url, { method: 'PUT', body })).status).toBe(204)
    const stored = await exports.JobObject.getByName('茶+1').fetch('https://object/job/result')
    expect(stored.headers.get('content-type')).toBe('application/octet-stream')
    expect(stored.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(body)
    const head = await exports.default.fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect((await exports.default.fetch(other)).status).toBe(404)
    expect((await exports.default.fetch(url, { method: 'PUT', body: '' })).status).toBe(204)
    const empty = await exports.default.fetch(url)
    expect(empty.status).toBe(200)
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
    const duplicate = await exports.default.fetch(url, {
      method: 'PUT',
      headers: { 'If-None-Match': '*' },
      body: 'overwrite',
    })
    expect(duplicate.status).toBe(412)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(204)
    expect((await exports.default.fetch(url)).status).toBe(404)
    expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(404)
  })

  it.each(['', 'name=', 'name=a&name=b', 'name=a&%6Eame=a', 'name=%ff'])(
    'requires one valid job result name for %s',
    async (query) => {
      const res = await exports.default.fetch(`https://app/job/result?${query}`, {
        method: 'PUT',
        body: 'data',
      })
      expect(res.status).toBe(400)
    },
  )

  it('rejects unsupported write conditions without creating a result', async () => {
    const url = 'https://app/job/result?name=invalid'
    const put = (headers: HeadersInit) =>
      exports.default.fetch(url, { method: 'PUT', headers, body: 'data' })
    expect((await put({ 'If-Match': '*' })).status).toBe(400)
    expect((await put({ 'If-None-Match': '"specific"' })).status).toBe(400)
    expect((await exports.default.fetch(url)).status).toBe(404)
  })
})

async function openJobSocket(name: string, query: string) {
  const response = await exports.default.fetch(
    'https://app/job/ws?name=' + encodeURIComponent(name) + '&' + query,
    {
      headers: { upgrade: 'websocket', 'sec-websocket-protocol': 'jobs.v1, echo' },
    },
  )
  const socket = response.webSocket
  if (!socket) throw new Error(`No WebSocket (${response.status}): ${await response.text()}`)
  socket.binaryType = 'arraybuffer'
  socket.accept()
  return { socket, protocol: response.headers.get('sec-websocket-protocol') }
}

async function exchange(
  socket: WebSocket,
  data: string | Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const reply = Promise.withResolvers<unknown>()
  const message = (event: MessageEvent<unknown>) => reply.resolve(event.data)
  const closed = (event: CloseEvent) =>
    reply.reject(new Error(`Closed: ${event.code} ${event.reason}`))
  socket.addEventListener('message', message)
  socket.addEventListener('close', closed)
  try {
    socket.send(data)
    const raw = await reply.promise
    if (raw === 'pong') return raw
    return typeof raw === 'string' ? JSON.parse(raw) : raw
  } finally {
    socket.removeEventListener('message', message)
    socket.removeEventListener('close', closed)
  }
}

async function closeJobSocket(socket: WebSocket) {
  if (socket.readyState !== WebSocket.OPEN) return
  const closed = Promise.withResolvers<void>()
  socket.addEventListener('close', () => closed.resolve(), { once: true })
  socket.close(1000, 'done')
  await closed.promise
}

function collectUntilPong(socket: WebSocket) {
  const frames: unknown[] = []
  const finished = Promise.withResolvers<unknown[]>()
  const collect = ({ data }: MessageEvent<unknown>) => {
    if (data === 'pong') {
      socket.removeEventListener('message', collect)
      finished.resolve(frames)
    } else frames.push(data)
  }
  socket.addEventListener('message', collect)
  return () => {
    socket.send('ping')
    return finished.promise
  }
}

describe('hibernating JobObject WebSockets', () => {
  it('broadcasts text by exact tag and binary to all peers of one evicted object', async () => {
    const name = 'broadcast'
    const [{ socket: news }, { socket: blank }, { socket: all }, { socket: other }] =
      await Promise.all([
        openJobSocket(name, 'tag=news&tag=%E8%8C%B6'),
        openJobSocket(name, 'tag='),
        openJobSocket(name, ''),
        openJobSocket('another-group', 'tag=news'),
      ])
    const sockets = [news, blank, all, other]
    try {
      const results = sockets.map(collectUntilPong)
      await evictDurableObject(exports.JobObject.getByName(name))
      const group = exports.JobObject.getByName(name)
      const count = async (suffix: string): Promise<unknown> => {
        const response = await group.fetch('https://object/job/ws/count' + suffix)
        expect(response.status).toBe(200)
        return response.json()
      }
      const counts = await Promise.all(
        ['', '?tag=', '?tag=news', '?tag=News', '?tag=%E8%8C%B6'].map(count),
      )
      expect(counts).toEqual([3, 1, 1, 0, 1])
      const post = async (tag: string, body: string | Uint8Array<ArrayBuffer>, sent: number) => {
        const response = await exports.default.fetch(
          `https://app/job/broadcast?name=${name}${tag}`,
          {
            method: 'POST',
            headers: {
              'content-type':
                typeof body === 'string' ? 'Text/Plain; charset=UTF-8' : 'application/octet-stream',
            },
            body,
          },
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ sent, skipped: 0, failed: 0 })
      }
      const bytes = new Uint8Array(8192).fill(255)
      await post('&tag=news', '\uFEFFnews', 1)
      await post('&tag=%E8%8C%B6', 'お茶', 1)
      await post('&tag=News', 'nobody', 0)
      await post('&tag=', 'blank', 1)
      await post('', bytes, 3)
      expect(await Promise.all(results.map((finish) => finish()))).toStrictEqual([
        ['\uFEFFnews', 'お茶', bytes.buffer],
        ['blank', bytes.buffer],
        [bytes.buffer],
        [],
      ])
      expect(await exchange(news, 'echo')).toMatchObject({ sequence: 1, text: 'echo' })
    } finally {
      await Promise.all(sockets.map(closeJobSocket))
    }
  })

  it('sets, reads and clears the WebSocket event timeout for one Durable Object', async () => {
    const stub = exports.JobObject.getByName('ws-timeout')
    const other = exports.JobObject.getByName('ws-other')
    const url = 'https://object/job/ws/timeout'
    const set = (ms: number) => stub.fetch(url, { method: 'PUT', body: String(ms) })
    const read = () =>
      runInDurableObject(stub, (_object, state) => state.getHibernatableWebSocketEventTimeout())
    expect(await (await stub.fetch(url)).json()).toBeNull()
    expect(await (await set(1)).json()).toBe(1)
    expect(await read()).toBe(1)
    expect(await (await set(604_800_000)).json()).toBe(604_800_000)
    expect((await set(604_800_001)).status).toBe(400)
    expect(await (await stub.fetch(url)).json()).toBe(604_800_000)
    expect(await (await other.fetch(url)).json()).toBeNull()
    expect(await (await set(0)).json()).toBeNull()
    expect(await read()).toBeNull()
  })

  it('enforces separate byte limits when replacing the object-wide heartbeat', async () => {
    await runInDurableObject(
      exports.JobObject.getByName('heart-limit'),
      async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const set = (request: string, response: string) =>
          runDurableCall(
            'durable.autoResponse.set',
            { request, response },
            new Uint8Array(),
            invocation,
          )
        const full = 'é'.repeat(1024)
        await set(full, full)
        await expect(set(full + 'x', 'short')).rejects.toThrow(/2048/)
        await expect(set('short', full + 'x')).rejects.toThrow(/2048/)
        expect(state.getWebSocketAutoResponse()?.request).toBe(full)
        expect(state.getWebSocketAutoResponse()?.response).toBe(full)
      },
    )
  })

  it('answers ping while hibernating and records a timestamp on the matching socket only', async () => {
    const name = 'heartbeat'
    const stub = exports.JobObject.getByName(name)
    const a = await openJobSocket(name, 'tag=first')
    const b = await openJobSocket(name, 'tag=second')
    try {
      await evictDurableObject(stub)
      expect(await exchange(a.socket, 'ping')).toBe('pong')
      expect(await exchange(a.socket, 'ping')).toBe('pong')
      const first = await exchange(a.socket, 'next')
      expect(first).toMatchObject({ sequence: 1, text: 'next' })
      const second = await exchange(b.socket, 'next')
      expect(second).not.toHaveProperty('last_ping_ms')
      const timestamp = await runInDurableObject(stub, async (_instance, state) => {
        const invocation = new Invocation({})
        invocation.durable = state
        const read = () =>
          runDurableCall('durable.autoResponse.get', {}, new Uint8Array(), invocation)
        expect(await read()).toEqual(json({ request: 'ping', response: 'pong' }))
        await runDurableCall('durable.autoResponse.clear', {}, new Uint8Array(), invocation)
        expect(await read()).toEqual(json(null))
        return state.getWebSocketAutoResponseTimestamp(state.getWebSockets('first')[0])?.getTime()
      })
      expect(timestamp).toBeGreaterThan(0)
      expect(first).toHaveProperty('last_ping_ms', timestamp)
      expect(await exchange(a.socket, 'ping')).toMatchObject({
        text: 'ping',
        sequence: 2,
        last_ping_ms: timestamp,
      })
    } finally {
      await Promise.all([closeJobSocket(a.socket), closeJobSocket(b.socket)])
    }
  })

  it('keeps the last valid attachment if an oversized replacement fails', async () => {
    const name = 'attachment'
    const { socket } = await openJobSocket(name, '')
    const stub = exports.JobObject.getByName(name)
    try {
      await runInDurableObject(stub, (_instance, state) => {
        const current = new WebSocketConnection(state.getWebSockets()[0], state)
        const encoder = new TextEncoder()
        const maxJsonBytes = 16_384 - 11
        const valid = encoder.encode(' '.repeat(maxJsonBytes - 1) + '8')
        const oversized = encoder.encode(' '.repeat(maxJsonBytes) + '9')
        current.run('websocket.setState', {}, valid)
        expect(() => current.run('websocket.setState', {}, oversized)).toThrow(/16384/)
        expect(current.run('websocket.state', {}, new Uint8Array())).toEqual(valid)
      })
      await evictDurableObject(stub)
      expect(await exchange(socket, 'after')).toMatchObject({ sequence: 9, text: 'after' })
    } finally {
      await closeJobSocket(socket)
    }
  })

  it('opens outbound WebSockets from Blood to an actual hibernating object', async () => {
    const name = 'client'
    const url = 'https://app/job/exchange?name=' + name
    const post = (body: string | Uint8Array<ArrayBuffer>) =>
      exports.default.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': typeof body === 'string' ? 'text/plain' : 'application/octet-stream',
        },
        body,
      })
    const text = '\ufeff雪\0'.repeat(1400)
    const reply = await post(text)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({
      text,
      tags: [],
      sequence: 1,
      object_id: exports.JobObject.idFromName(name).toString(),
    })
    const binary = Uint8Array.from({ length: 8193 }, (_, i) => i * 41)
    expect(await (await post(binary)).arrayBuffer()).toStrictEqual(binary.buffer)
    expect(await (await post(new Uint8Array())).arrayBuffer()).toStrictEqual(new ArrayBuffer(0))
    expect(await (await post('ping')).text()).toBe('pong')
    expect(await (await post('bye')).json()).toMatchObject({ code: 4000, reason: 'done' })
  })

  it('isolates simultaneous outbound connections and validates exchange input', async () => {
    const base = 'https://app/job/exchange?name=multiple'
    const requests = Array.from({ length: 8 }, (_, i) => 'msg-' + i)
    const replies = await Promise.all(
      requests.map(async (body) => {
        const result = await exports.default.fetch(base, { method: 'POST', body })
        const reply: unknown = await result.json()
        return reply
      }),
    )
    const id = exports.JobObject.idFromName('multiple').toString()
    expect(replies).toEqual(
      requests.map((text) => ({ text, tags: [], sequence: 1, object_id: id })),
    )
    const bad = await Promise.all([
      exports.default.fetch(base),
      exports.default.fetch(base + '&name=x', { method: 'POST', body: 'input' }),
      exports.default.fetch(base, {
        method: 'POST',
        body: 'input',
        headers: { 'content-type': 'application/json' },
      }),
      exports.default.fetch(base, {
        method: 'POST',
        body: Uint8Array.of(255),
        headers: { 'content-type': 'text/plain' },
      }),
    ])
    expect(bad.map(({ status }) => status)).toEqual([405, 400, 415, 400])
  })

  it('requires exactly one job name and a WebSocket upgrade on the public route', async () => {
    const url = 'https://app/job/ws?'
    const headers = { upgrade: 'websocket' }
    const responses = await Promise.all([
      exports.default.fetch(url + 'name=a'),
      exports.default.fetch(url, { headers }),
      exports.default.fetch(url + 'name=a&name=b', { headers }),
      exports.default.fetch(url + 'name=%ZZ', { headers }),
      exports.default.fetch(url + 'name=a&protocol=other', { headers }),
      exports.default.fetch(url + 'name=a&protocol=jobs.v1&proto%63ol=echo', {
        headers: { ...headers, 'sec-websocket-protocol': 'jobs.v1, echo' },
      }),
    ])
    expect(responses.map((r) => r.status)).toEqual([400, 400, 400, 400, 400, 400])
    expect(await responses[4].text()).toBe('invalid WebSocket upgrade')
    expect(await responses[5].text()).toBe('invalid protocol')
  })

  it('restores per-connection counters and tags after an actual object eviction', async () => {
    const name = 'room'
    const id = exports.JobObject.idFromName(name).toString()
    const stub = exports.JobObject.getByName(name)
    const a = await openJobSocket(name, 'protocol=jobs%2Ev1&tag=%E8%8C%B6&tag=%E8%8C%B6')
    const b = await openJobSocket(name, '')
    try {
      expect(a.protocol).toBe('jobs.v1')
      expect(b.protocol).toBeNull()
      const left = { object_id: id, tags: ['茶'] }
      const right = { object_id: id, tags: [] }
      expect(await exchange(a.socket, 'first')).toEqual({ ...left, sequence: 1, text: 'first' })
      expect(await exchange(b.socket, 'other')).toEqual({ ...right, sequence: 1, text: 'other' })
      expect(await exchange(a.socket, '次')).toEqual({ ...left, sequence: 2, text: '次' })
      await evictDurableObject(stub)
      expect(await exchange(b.socket, '')).toEqual({ ...right, sequence: 2, text: '' })
      const binary = new Uint8Array(8192).fill(255)
      expect(await exchange(a.socket, binary)).toStrictEqual(binary.buffer)
      expect(await exchange(a.socket, '\uFEFFok')).toEqual({
        ...left,
        sequence: 3,
        text: '\uFEFFok',
      })
      const closed = Promise.withResolvers<CloseEvent>()
      a.socket.addEventListener('close', (event) => closed.resolve(event), { once: true })
      a.socket.send('bye')
      await expect(closed.promise).resolves.toMatchObject({ code: 4000, reason: 'done' })
    } finally {
      await Promise.all([closeJobSocket(a.socket), closeJobSocket(b.socket)])
    }
  })

  it('preserves the order of consecutive messages through the Worker and object', async () => {
    const { socket } = await openJobSocket('burst', 'tag=news')
    const id = exports.JobObject.idFromName('burst').toString()
    const closed = Promise.withResolvers<CloseEvent>()
    const received: unknown[] = []
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (typeof event.data === 'string') received.push(JSON.parse(event.data))
    })
    socket.addEventListener('close', (event) => closed.resolve(event), { once: true })
    const messages = Array.from({ length: 32 }, (_, i) => String(i))
    try {
      for (const text of messages) socket.send(text)
      socket.send('bye')
      await expect(closed.promise).resolves.toMatchObject({ code: 4000, reason: 'done' })
      expect(received).toEqual(
        messages.map((text, i) => ({ text, tags: ['news'], object_id: id, sequence: i + 1 })),
      )
    } finally {
      await closeJobSocket(socket)
    }
  })

  it('accepts ten distinct tags and 256 UTF-8 bytes per tag', async () => {
    const tags = Array.from({ length: 9 }, (_, i) => 'room-' + String(i))
    tags.push('é'.repeat(128))
    const { socket } = await openJobSocket(
      'limits',
      [...tags, tags[0]].map((tag) => 'tag=' + encodeURIComponent(tag)).join('&'),
    )
    try {
      const reply = await exchange(socket, 'limits')
      expect(reply).toHaveProperty('tags.length', 10)
      expect(reply).toHaveProperty('tags', expect.arrayContaining(tags))
    } finally {
      await closeJobSocket(socket)
    }
  })

  it.each([
    'tag=%zz',
    'protocol=unsupported',
    'tag=' + 'é'.repeat(128) + '!',
    Array.from({ length: 11 }, (_, i) => 'tag=' + String(i)).join('&'),
  ])('rejects an invalid upgrade %s', async (query) => {
    const response = await exports.JobObject.getByName('invalid').fetch(
      'https://job/job/ws?' + query,
      { headers: { upgrade: 'websocket' } },
    )
    expect(response.status).toBe(400)
    expect(response.webSocket).toBeFalsy()
  })
})

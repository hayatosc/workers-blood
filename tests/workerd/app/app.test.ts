import {
  createExecutionContext,
  createScheduledController,
  evictDurableObject,
  introspectWorkflowInstance,
  reset,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from './build/worker.mjs'

afterEach(reset)

const get = (path: string) => exports.default.fetch(`https://app${path}`)
const addText = async () => exports.Counter.getByName('js').add('seven')
const post = (size: number) =>
  exports.default.fetch('https://app/length', { method: 'POST', body: new Uint8Array(size) })
const json = async (path: string): Promise<unknown> => (await get(path)).json()

describe('a derived Durable Object class', () => {
  it('keeps one state per object name and runs init once per start', async () => {
    expect(await json('/counter?name=a')).toBe(1)
    expect(await json('/counter?name=a')).toBe(2)
    expect(await json('/counter?name=b')).toBe(1)
    expect(await json('/counter?name=a&op=starts')).toBe(1)
    await evictDurableObject(exports.Counter.getByName('a'))
    expect(await json('/counter?name=a')).toBe(3)
    expect(await json('/counter?name=a&op=starts')).toBe(2)
  })

  it('carries a failure back with its name, message and status', async () => {
    const response = await get('/counter?op=refuse')
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ name: 'RangeError', message: 'not today' })
  })

  it('runs the alarm operation only from the runtime', async () => {
    expect(await json('/counter?name=alarm&op=expire')).toBe(0)
    expect(await runDurableObjectAlarm(exports.Counter.getByName('alarm'))).toBe(true)
    expect(await json('/counter?name=alarm&op=read')).toBe(1000)
    const refused = await get('/counter?name=alarm&op=alarm')
    expect(refused.status).toBe(500)
    expect(await refused.json()).toMatchObject({ name: 'TypeError' })
  })

  it('answers a caller written in JavaScript', async () => {
    expect(await exports.Counter.getByName('js').add(7)).toBe(7)
    await expect(addText()).rejects.toThrow('argument 1 of `add`')
  })
})

// An RPC promise that rejects counts as unhandled unless an async function adopts it.
const failing = async (call: () => Promise<unknown>) => call()
const ledger = () => exports.Ledger.getByName('books')

describe('the storage of a derived object', () => {
  it('undoes an SQL transaction that fails half way', async () => {
    await ledger().move_cents('a', 'b', 100)
    expect(await ledger().balances()).toEqual([-100, 100])
    await expect(failing(() => ledger().move_cents('a', 'b', 50))).rejects.toThrow('Constraint')
    expect(await ledger().balances()).toEqual([-100, 100])
  })

  it('keeps or undoes keys and SQL together', async () => {
    await ledger().move_cents('a', 'b', 5)
    await ledger().rename('a', 'c', false)
    expect(await ledger().called()).toBe('c')
    await expect(failing(() => ledger().rename('b', 'd', true))).rejects.toThrow('changed my mind')
    expect(await ledger().called()).toBe('c')
    expect(await ledger().balances()).toEqual([5, -5])
  })

  it('undoes what a trap left open, and takes the next event', async () => {
    await ledger().rename('a', 'b', false)
    await expect(failing(() => ledger().trap_inside_transaction())).rejects.toThrow('trap')
    expect(await ledger().called()).toBe('b')
  })

  it('reads a large result a page at a time', async () => {
    expect(await ledger().fill(1000)).toEqual([400, 400, 200])
  })

  it('keeps the promises that the memory layers keep', async () => {
    expect(await ledger().broken_promises()).toEqual([])
  })

  it('empties itself', async () => {
    await ledger().rename('a', 'b', false)
    await ledger().clear()
    expect(await ledger().called()).toBe('')
    // The tables went with the rows.
    await expect(failing(() => ledger().balances())).rejects.toThrow('Error.Internal')
  })
})

describe('a derived entrypoint', () => {
  it('passes typed arguments and returns unit as no value', async () => {
    expect(await json('/price')).toBe(1200)
    expect(await json('/price?forget=tea')).toBe(1200)
    expect((await get('/price?forget=')).status).toBe(500)
  })
})

describe('a derived Workflow', () => {
  it('runs each operation as a named step', async () => {
    const id = crypto.randomUUID()
    await using flow = await introspectWorkflowInstance(env.TEST_CHECKOUT, id)
    await env.TEST_CHECKOUT.create({ id, params: { item: 'tea', count: 2, cents: 900 } })
    expect(await flow.waitForStepResult({ name: 'reserve' })).toBe('tea x2')
    await flow.waitForStatus('complete')
    expect(await flow.getOutput()).toBe(900)
  })
})

describe('wb_main', () => {
  it('runs cron events and takes queue messages', async () => {
    const ctx = createExecutionContext()
    const event = createScheduledController({ cron: '*/5 * * * *', scheduledTime: 0 })
    await worker.scheduled(event, env, ctx)
    await waitOnExecutionContext(ctx)
    expect(await env.KV.get('tick')).toBe('*/5 * * * *')
    await env.JOBS.send('pack the tea', { contentType: 'text' })
    await vi.waitFor(
      async () => expect(await env.KV.get('consumed')).toContain('pack the tea'),
      5000,
    )
  })

  it('buffers a request body and refuses one above the limit', async () => {
    expect(await (await post(70_000)).json()).toBe(70_000)
    expect((await post(16_777_217)).status).toBe(413)
  })

  it('answers std.sys.Random and std.sys.Env', async () => {
    expect(await json('/system')).toEqual([
      false,
      'hello',
      expect.arrayContaining(['GREETING']) as unknown,
    ])
  })
})

describe('started calls', () => {
  it('overlap, settle together and leave a write in the background', async () => {
    let active = 0
    let most = 0
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      most = Math.max(most, ++active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      return new Response(new URL(new Request(input).url).pathname)
    })
    try {
      const path = `/page?a=${encodeURIComponent('https://one.example/abc')}&b=${encodeURIComponent('https://two.example/')}`
      expect(await json(path)).toEqual([[4, 1], false])
      expect(most).toBe(2)
      await vi.waitFor(async () => expect(await env.KV.get('seen')).toBe('\u0001'))
      expect(await json(path)).toEqual([[4, 1], true])
      await env.KV.delete('seen')
      fetch.mockRejectedValueOnce(Object.assign(new Error('reset'), { retryable: true }))
      const failed = await get(path)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({ message: 'reset', retryable: true })
      expect(await env.KV.get('seen')).toBeNull()
    } finally {
      fetch.mockRestore()
    }
  })
})

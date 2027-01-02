import { readFileSync } from 'node:fs'
import { describe, expect, inject, it, vi } from 'vitest'
import {
  bridgeBloodPath,
  bundleBridgeJs,
  extractEmbeddedJs,
  renderBridgeBlood,
} from '../scripts/gen-bridge.ts'
import type {
  createDurableObjectAlarm,
  createDurableObjectFetch,
  createPagesFunction,
  createRpcHandler,
  createWorkflow,
  createWorkflowStep,
  WorkflowStepLike,
  createWorker,
} from './worker.ts'

interface BridgeModule {
  createWorker: typeof createWorker
  createDurableObjectFetch: typeof createDurableObjectFetch
  createDurableObjectAlarm: typeof createDurableObjectAlarm
  createPagesFunction: typeof createPagesFunction
  createRpcHandler: typeof createRpcHandler
  createWorkflow: typeof createWorkflow
  createWorkflowStep: typeof createWorkflowStep
}

function isBridgeModule(value: unknown): value is BridgeModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createWorker' in value &&
    typeof value.createWorker === 'function' &&
    'createDurableObjectAlarm' in value &&
    typeof value.createDurableObjectAlarm === 'function' &&
    'createDurableObjectFetch' in value &&
    typeof value.createDurableObjectFetch === 'function' &&
    'createPagesFunction' in value &&
    typeof value.createPagesFunction === 'function' &&
    'createRpcHandler' in value &&
    typeof value.createRpcHandler === 'function' &&
    'createWorkflow' in value &&
    typeof value.createWorkflow === 'function' &&
    'createWorkflowStep' in value &&
    typeof value.createWorkflowStep === 'function'
  )
}

const wasm = inject('wasm')
const wasmPaths = {
  hello: wasm['hello-kv'],
  http: wasm['http-host'],
  durable: wasm.workerd,
}

async function loadBridge(handler: keyof typeof wasmPaths = 'hello') {
  const bloodSource = readFileSync(bridgeBloodPath, 'utf8')
  const embeddedJs = extractEmbeddedJs(bloodSource)
  const dataUrl = `data:text/javascript;base64,${Buffer.from(embeddedJs, 'utf8').toString('base64')}`
  const loaded: unknown = await import(dataUrl)
  if (!isBridgeModule(loaded)) {
    throw new Error('Missing bridge export')
  }

  const wasmBytes = readFileSync(wasmPaths[handler])
  const wasmMod = await WebAssembly.compile(wasmBytes)
  return { loaded, wasmMod }
}

describe('embedded JSPI bridge in pkg/workers/src/bridge.blood', () => {
  it('stays byte-for-byte in sync with bun build js/worker.ts', () => {
    const actual = readFileSync(bridgeBloodPath, 'utf8')
    const expected = renderBridgeBlood(bundleBridgeJs())
    expect(actual).toBe(expected)
  })

  it('keeps exact wall nanoseconds and pre-epoch zone offsets through the clock imports', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const worker = loaded.createWorker(wasmMod)
    const wall = Date.parse('2026-06-25T16:01:02.123Z')
    const now = vi.spyOn(Date, 'now').mockReturnValue(wall)
    const zone = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (
      this: Date,
    ) {
      return this.getTime() === -1 ? -330 : 0
    })
    try {
      const response = await worker.fetch(new Request('https://app/clock'), {})
      expect(response.status).toBe(200)
      expect(response.headers.get('x-wall-ns')).toBe(String(BigInt(wall) * 1_000_000n))
      expect(response.headers.get('x-offset')).toBe('19800')
      expect(Number(response.headers.get('x-elapsed-ns'))).toBeGreaterThanOrEqual(3_000_000)
      expect(Date.parse(await response.text())).toBe(wall)
    } finally {
      now.mockRestore()
      zone.mockRestore()
    }
  })

  it('routes all five std.Log levels through the embedded console import', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const worker = loaded.createWorker(wasmMod)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const response = await worker.fetch(new Request('https://app/logs?verbose=1'), {})
      expect(response.status).toBe(204)
      expect(debug.mock.calls).toEqual([
        [{ level: 'trace', message: 'request received' }],
        [{ level: 'debug', message: 'looking up record' }],
      ])
      expect(info).toHaveBeenCalledExactlyOnceWith({
        level: 'info',
        message: 'found 茶',
        fields: { name: '茶', id: '18446744073709551615', cached: true },
      })
      expect(warn).toHaveBeenCalledExactlyOnceWith({
        level: 'warn',
        message: 'retry',
        target: 'catalog',
        trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        span_id: '00f067aa0ba902b7',
        fields: { attempt: 2, delay: 1.5 },
      })
      expect(error).toHaveBeenCalledExactlyOnceWith({
        level: 'error',
        message: 'connection failed',
      })
    } finally {
      debug.mockRestore()
      info.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    }
  })

  it('exposes connect only for modules with a connection handler', async () => {
    const { loaded, wasmMod } = await loadBridge()
    expect(loaded.createWorker(wasmMod)).not.toHaveProperty('connect')
    const http = await loadBridge('http')
    expect(http.loaded.createWorker(http.wasmMod)).toHaveProperty('connect', expect.any(Function))
  })

  it('requires an explicit RPC export before accepting calls', async () => {
    const { loaded, wasmMod } = await loadBridge()
    expect(() => loaded.createRpcHandler(wasmMod)).toThrow('Missing wb_handle_rpc export')
  })

  it('separates malformed RPC calls from handler rejection and recovers per invocation', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const ctx = { props: { prefix: 'Hello' } }
    await expect(greet({ name: 42 }, {}, {})).rejects.toThrow('invalid RPC input')
    await expect(greet({ name: 'A' }, {}, {})).rejects.toThrow('Missing prefix')
    await expect(greet({ name: null }, {}, ctx)).rejects.toThrow('invalid RPC input')
    await expect(greet({ name: 'B' }, {}, ctx)).resolves.toBe('Hello, B!')
  })

  it('returns live RPC bodies from Blood alongside ordinary JSON replies', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const ctx = { props: { prefix: 'Hello' } }
    const [body, text] = await Promise.all([
      greet({ name: '緑茶', stream: true }, {}, ctx),
      greet({ name: 'Blood' }, {}, ctx),
    ])
    expect(text).toBe('Hello, Blood!')
    if (!(body instanceof ReadableStream)) throw new Error('Expected an RPC stream')
    expect(await new Response(body).text()).toBe('Hello, 緑茶!')
  })

  it('lets a caller cancel a generated RPC stream without disturbing another reply', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const ctx = { props: { prefix: 'Hello' } }
    const name = '茶'.repeat(65536)
    const [first, second] = await Promise.all([
      greet({ name, stream: true }, {}, ctx),
      greet({ name, stream: true }, {}, ctx),
    ])
    if (!(first instanceof ReadableStream) || !(second instanceof ReadableStream))
      throw new Error('Expected two RPC streams')
    await first.cancel('finished')
    expect(await new Response(second).text()).toBe(`Hello, ${name}!`)
  })

  it('releases RPC arguments when encoding, decoding or handling ends without a transfer', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const ctx = { props: { prefix: 'Hi' } }
    const cancel = vi.fn<() => void>()
    const input = () => new ReadableStream<Uint8Array>({ cancel })
    await expect(greet({ name: 1n }, {}, ctx, input())).rejects.toThrow(TypeError)
    await expect(greet({ name: 1 }, {}, ctx, input())).rejects.toThrow('invalid RPC input')
    await expect(greet({ name: 'Tea' }, {}, {}, input())).rejects.toThrow('Missing prefix')
    await expect(greet({ name: 'Tea' }, {}, ctx, input())).resolves.toBe('Hi, Tea!')
    expect(cancel).toHaveBeenCalledTimes(4)
  })

  it('requires an explicit Workflow step export', async () => {
    const { loaded, wasmMod } = await loadBridge()
    expect(() => loaded.createWorkflow(wasmMod)).toThrow('Missing wb_handle_workflow export')
    expect(() => loaded.createWorkflowStep(wasmMod)).toThrow(
      'Missing wb_handle_workflow_step export',
    )
  })

  it('lets the Workflow engine replay a saved result without recomputing a step', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const run = loaded.createWorkflow(wasmMod)
    const perform = vi
      .fn<WorkflowStepLike['do']>()
      .mockImplementationOnce((...args: Parameters<WorkflowStepLike['do']>) => {
        const name = args[0]
        const callback = args.length === 2 ? args[1] : args[2]
        return callback({ step: { name, count: 1 }, attempt: 1 })
      })
      .mockResolvedValueOnce({ message: 'from history' })
      .mockResolvedValueOnce({ message: 42 })
    const event = {
      instanceId: 'run-1',
      workflowName: 'welcome',
      timestamp: new Date(42),
      schedule: { cron: '0 10 * * *', scheduledTime: 123 },
      payload: { name: 'Blood' },
    }
    const step = { do: perform }
    await expect(run({ ...event, payload: {} }, step, {})).rejects.toThrow('invalid workflow event')
    expect(perform).not.toHaveBeenCalled()
    await expect(run(event, step, {})).resolves.toEqual({ message: 'Hello, Blood!' })
    expect(perform).toHaveBeenCalledExactlyOnceWith(
      'Build greeting',
      { retries: { limit: 2, delay: 250, backoff: 'linear' }, timeout: 5_000 },
      expect.any(Function),
    )
    await expect(run(event, step, {})).resolves.toEqual({ message: 'from history' })
    await expect(run(event, step, {})).rejects.toThrow('greeting step failed: CallError.BadWire')
    expect(perform.mock.calls.map(([name]) => name)).toEqual(
      Array.from({ length: 3 }, () => 'Build greeting'),
    )
  })

  it('stops before the greeting step on a timeout or a malformed event payload', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const run = loaded.createWorkflow(wasmMod)
    const perform = vi.fn<WorkflowStepLike['do']>()
    const waitForEvent = vi
      .fn<NonNullable<WorkflowStepLike['waitForEvent']>>()
      .mockRejectedValueOnce(Object.assign(new Error('expired'), { name: 'WorkflowTimeoutError' }))
      .mockResolvedValueOnce({ type: 'greet', timestamp: new Date(10), payload: { name: 1 } })
    const event = {
      instanceId: 'run-2',
      workflowName: 'welcome',
      timestamp: new Date(1),
      payload: { name: 'initial', wait_for_name: true },
    }
    const step = { do: perform, waitForEvent }
    await expect(run(event, step, {})).rejects.toThrow('greeting event timed out')
    expect(waitForEvent).toHaveBeenCalledExactlyOnceWith('Wait for name', {
      type: 'greet',
      timeout: 60_000,
    })
    await expect(run(event, step, {})).rejects.toThrow('greeting event failed: CallError.BadWire')
    expect(perform).not.toHaveBeenCalled()
  })

  it('preserves step input across retries and rejects malformed contexts before handling', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createWorkflowStep(wasmMod)
    const input = { name: '雪'.repeat(2048) }
    const step = { name: 'Build greeting', count: 3 }
    const context = { step, attempt: 1 }
    await expect(greet(input, { step, attempt: 0 }, {})).rejects.toThrow('invalid workflow step')
    await expect(greet({ name: [] }, context, {})).rejects.toThrow('invalid workflow step')
    await expect(
      greet(input, { ...context, step: { name: 'Unknown', count: 1 } }, {}),
    ).rejects.toThrow('unknown greeting step')
    const output = { message: `Hello, ${input.name}!` }
    await expect(greet(input, context, {})).resolves.toEqual(output)
    await expect(greet(input, { step, attempt: 2 }, {})).resolves.toEqual(output)
  })

  it('executes real hello-kv Wasm directly from the embedded ESM source', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const worker = loaded.createWorker(wasmMod)

    const res = await worker.fetch(new Request('http://example.com/'), { GREETING: 'Hello!' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ message: 'Hello!' })
  })

  it('requires a dedicated Durable Object entry instead of dispatching the public Worker', async () => {
    const { loaded, wasmMod } = await loadBridge()
    expect(() => loaded.createDurableObjectFetch(wasmMod)).toThrow('Missing wb_handle_durable')
    expect(() => loaded.createDurableObjectAlarm(wasmMod)).toThrow('Missing wb_handle_alarm')
  })

  it('uses the active Durable Object identity and propagates failed RPC storage reads', async () => {
    const { loaded, wasmMod } = await loadBridge('durable')
    const describeJob = loaded.createRpcHandler(wasmMod)
    const text = 'b'.repeat(64)
    const getAlarm = vi
      .fn<() => Promise<number | null>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(123456)
    const state = { id: { toString: () => text }, storage: { getAlarm } }
    const input = { task: 'inspect', id: 'a'.repeat(64), scheduled_time_ms: 999 }
    await expect(describeJob(input, {}, {})).rejects.toThrow('missing job ID')
    await expect(describeJob({ task: 123 }, {}, state)).rejects.toThrow('invalid RPC input')
    expect(getAlarm).not.toHaveBeenCalled()
    await expect(describeJob(input, {}, state)).rejects.toThrow('job alarm unavailable')
    await expect(describeJob(input, {}, state)).resolves.toEqual({
      id: text,
      task: 'inspect',
      scheduled_time_ms: 123456,
    })
    expect(getAlarm).toHaveBeenCalledTimes(2)
  })

  it('dispatches concurrent requests to the object export with distinct state', async () => {
    const { loaded, wasmMod } = await loadBridge('durable')
    const fetchObject = loaded.createDurableObjectFetch(wasmMod)
    const ids = ['a'.repeat(64), 'b'.repeat(64)]
    const replies = await Promise.all(
      ids.map(async (text) => {
        const response = await fetchObject(
          new Request('https://object/job'),
          {},
          {
            id: { toString: () => text },
          },
        )
        expect(response.status).toBe(200)
        return response.text()
      }),
    )
    expect(replies).toEqual(ids)
  })

  it('preserves retry metadata and rejects an alarm delivery when the object write fails', async () => {
    const { loaded, wasmMod } = await loadBridge('durable')
    const alarm = loaded.createDurableObjectAlarm(wasmMod)
    const id = { toString: () => 'f'.repeat(64) }
    const kv = {
      get: vi.fn<() => undefined>(),
      put: vi.fn<(key: string, value: Uint8Array) => void>(),
      delete: vi.fn<() => boolean>(),
    }
    const info = { isRetry: true, retryCount: 2, scheduledTime: 4_102_444_800_123 }
    await alarm(info, {}, { id, storage: { kv } })
    expect(kv.put).toHaveBeenCalledOnce()
    const [key, bytes] = kv.put.mock.calls[0]
    expect(key).toBe('last_alarm')
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      info: { is_retry: true, retry_count: 2, scheduled_time_ms: info.scheduledTime },
    })
    kv.put.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    await expect(alarm(info, {}, { id, storage: { kv } })).rejects.toThrow('alarm storage failed')
    expect(kv.put).toHaveBeenCalledTimes(2)
    await expect(alarm({ ...info, retryCount: -1 }, {}, { id, storage: { kv } })).rejects.toThrow(
      TypeError,
    )
    expect(kv.put).toHaveBeenCalledTimes(2)
  })

  it('keeps concurrent Pages requests and their environment bindings separate', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const onRequest = loaded.createPagesFunction(wasmMod)
    const invoke = (message: string, method = 'GET') =>
      onRequest({
        request: new Request('https://pages.example/', { method }),
        env: { GREETING: message },
        params: {},
        functionPath: '/',
        next() {
          throw new Error('Unexpected middleware call')
        },
      })
    const [a, b, head] = await Promise.all([invoke('雪'), invoke('茶'), invoke('head', 'HEAD')])
    expect(await a.json()).toMatchObject({ message: '雪' })
    expect(await b.json()).toMatchObject({ message: '茶' })
    expect(head.status).toBe(405)
    expect(head.body).toBeNull()
  })
})

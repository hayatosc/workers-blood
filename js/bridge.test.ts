import { readFileSync } from 'node:fs'
import { describe, expect, inject, it, vi } from 'vitest'
import { addCpuSignal } from '../cli/wasm.ts'
import {
  bridgeBloodPath,
  bundleBridgeJs,
  extractEmbeddedJs,
  renderBridgeBlood,
} from '../scripts/gen-bridge.ts'
import { cpuSignal } from './instance.ts'
import { TraceSpans, type TracingLike } from './invocation.ts'
import type {
  createDurableObjectAlarm,
  createDurableObjectFetch,
  createHonoMiddleware,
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
  createHonoMiddleware: typeof createHonoMiddleware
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
    'createHonoMiddleware' in value &&
    typeof value.createHonoMiddleware === 'function' &&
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
  app: wasm.app,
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

type Span = ReturnType<TracingLike['startSpan']>

function traceSpan(spanId: string, isTraced = true) {
  return {
    isTraced,
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId, traceFlags: 1 }),
    setAttribute: vi.fn<NonNullable<Span['setAttribute']>>(),
    updateName: vi.fn<NonNullable<Span['updateName']>>(),
    setStatus: vi.fn<NonNullable<Span['setStatus']>>(),
    addLink: vi.fn<NonNullable<Span['addLink']>>(),
    end: vi.fn<NonNullable<Span['end']>>(),
  }
}

function traceProvider(...spans: ReturnType<typeof traceSpan>[]) {
  let active: Span | undefined
  const started: unknown[] = []
  return {
    started,
    getActiveSpan: () => active,
    startSpan(name: string) {
      started.push([name, active?.spanContext()])
      const span = spans.shift()
      if (!span) throw new Error('tracing unavailable')
      return span
    },
    withActiveSpan<T>(span: Span, run: () => T) {
      const previous = active
      active = span
      try {
        return run()
      } finally {
        active = previous
      }
    },
  }
}

function written(bytes: Uint8Array) {
  return bytes.length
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

  it('reads active span IDs for log correlation and only annotates recorded spans', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const worker = loaded.createWorker(wasmMod)
    const traced = traceSpan('abc1234567890123')
    const logs = traceSpan('def1234567890123', false)
    const disabled = traceSpan('0000000000000000', false)
    const results = await Promise.all(
      [traced, logs, disabled, undefined].map(async (span) => {
        const tracing = { ...traceProvider(), getActiveSpan: () => span }
        const response = await worker.fetch(
          new Request('https://app/span-context'),
          {},
          { tracing },
        )
        return [response.status, response.headers.get('x-span'), await response.text()]
      }),
    )
    expect(results).toEqual([
      [200, traced.spanContext().spanId, traced.spanContext().traceId],
      [200, logs.spanContext().spanId, logs.spanContext().traceId],
      [204, null, ''],
      [204, null, ''],
    ])
    expect(traced.updateName).toHaveBeenCalledExactlyOnceWith('GET /catalog/:sku')
    expect(traced.setAttribute).toHaveBeenCalledWith('shop', '茶')
    expect(traced.setAttribute).toHaveBeenCalledWith('sku', '18446744073709551615')
    expect(logs.updateName).not.toHaveBeenCalled()
    expect(logs.setAttribute).not.toHaveBeenCalled()
    expect(traced.end).not.toHaveBeenCalled()
    expect(logs.end).not.toHaveBeenCalled()
  })

  it('correlates std.Log records with open Workers spans across a suspension', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const outer = traceSpan('1111111111111111')
    const inner = traceSpan('2222222222222222')
    const tracing = traceProvider(outer, inner)
    const observed: unknown[] = []
    const info = vi.spyOn(console, 'info').mockImplementation((record: unknown) => {
      observed.push([tracing.getActiveSpan()?.spanContext(), record])
    })
    try {
      const worker = loaded.createWorker(wasmMod)
      const response = await worker.fetch(new Request('https://app/spans'), {}, { tracing })
      expect(await response.text()).toBe('traced')
      expect(tracing.started).toEqual([
        ['catalog', undefined],
        ['lookup', outer.spanContext()],
      ])
      expect(tracing.getActiveSpan()).toBeUndefined()
      expect(outer.setAttribute.mock.calls).toEqual([
        ['item', '茶'],
        ['id', '18446744073709551615'],
        ['count', 1],
      ])
      expect(inner.setAttribute.mock.calls).toEqual([
        ['blood.target', 'storage'],
        ['attempt', 1],
        ['cached', false],
      ])
      expect(inner.addLink).not.toHaveBeenCalled()
      expect(observed).toEqual([
        [
          inner.spanContext(),
          {
            level: 'info',
            target: 'storage',
            message: 'read item',
            span_id: inner.spanContext().spanId,
            trace_id: inner.spanContext().traceId,
          },
        ],
      ])
      expect(outer.setStatus).toHaveBeenCalledExactlyOnceWith({ code: 'ok' })
      expect(inner.setStatus).toHaveBeenCalledExactlyOnceWith({ code: 'error' })
      expect(outer.end).toHaveBeenCalledTimes(1)
      expect(inner.end).toHaveBeenCalledTimes(1)
      expect(inner.end).toHaveBeenCalledBefore(outer.end)
    } finally {
      info.mockRestore()
    }
  })

  it('keeps std.Log spans inactive when tracing is missing, disabled or unavailable', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const worker = loaded.createWorker(wasmMod)
    const first = traceSpan('1111111111111111', false)
    const second = traceSpan('2222222222222222', false)
    const results = await Promise.all(
      [undefined, traceProvider(first, second), traceProvider()].map(async (tracing) => {
        const response = await worker.fetch(new Request('https://app/spans'), {}, { tracing })
        return response.text()
      }),
    )
    expect(results).toEqual(['inactive', 'inactive', 'inactive'])
    expect(first.end).toHaveBeenCalledTimes(1)
    expect(second.end).toHaveBeenCalledTimes(1)
    expect(first.setAttribute).not.toHaveBeenCalled()
    expect(second.setStatus).not.toHaveBeenCalled()
  })

  it('links foreign parents and closes unfinished spans inside out even after a provider error', () => {
    const first = traceSpan('1111111111111111')
    const second = traceSpan('2222222222222222')
    const last = traceSpan('3333333333333333')
    const tracing = traceProvider(first, second, last)
    const spans = new TraceSpans(tracing)
    const remote = { ...first.spanContext(), traceId: 'b'.repeat(32) }
    expect(spans.begin({ name: 'one', parent: null }, written)).toBeGreaterThan(0)
    expect(spans.begin({ name: 'two', parent: remote }, written)).toBeGreaterThan(0)
    expect(second.addLink).toHaveBeenCalledExactlyOnceWith({ context: remote })
    expect(tracing.started).toEqual([
      ['one', undefined],
      ['two', undefined],
    ])
    expect(spans.begin({ name: 'three', parent: null }, () => -300)).toBe(-300)
    expect(last.end).toHaveBeenCalledTimes(1)
    second.end.mockImplementation(() => {
      throw new Error('unavailable')
    })
    spans.dispose()
    spans.dispose()
    expect(second.end).toHaveBeenCalledBefore(first.end)
    expect(second.end).toHaveBeenCalledTimes(1)
    expect(first.end).toHaveBeenCalledTimes(1)
  })

  it('emits one record when span activation fails and never adopts foreign IDs', () => {
    const local = traceSpan('1111111111111111')
    const tracing = traceProvider(local)
    const spans = new TraceSpans(tracing)
    const write = vi.fn<() => void>()
    const activate = vi.spyOn(tracing, 'withActiveSpan')
    const { traceId, spanId } = local.spanContext()
    expect(spans.begin({ name: 'fetch', parent: null }, written)).toBeGreaterThan(0)
    spans.emit('b'.repeat(32), spanId, write)
    expect(activate).not.toHaveBeenCalled()
    activate.mockImplementationOnce(() => {
      throw new Error('before')
    })
    spans.emit(traceId, spanId, write)
    activate.mockImplementationOnce((_, run) => {
      run()
      throw new Error('after')
    })
    spans.emit(traceId, spanId, write)
    spans.end({ span_id: spanId, status: 'unset' })
    spans.emit(traceId, spanId, write)
    expect(activate).toHaveBeenCalledTimes(2)
    expect(write).toHaveBeenCalledTimes(4)
    expect(local.setStatus).not.toHaveBeenCalled()
    expect(local.end).toHaveBeenCalledTimes(1)
  })

  it('inspects each Wasm module once across handler factories and checks every required export', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const { wasmMod: http } = await loadBridge('http')
    const inspect = vi.spyOn(WebAssembly.Module, 'exports')
    try {
      expect(loaded.createWorker(wasmMod)).not.toHaveProperty('connect')
      loaded.createPagesFunction(wasmMod)
      expect(() => loaded.createHonoMiddleware(wasmMod)).toThrow('Missing wb_handle_hono export')
      loaded.createHonoMiddleware(http)
      expect(loaded.createWorker(http)).toHaveProperty('connect', expect.any(Function))
      expect(inspect).toHaveBeenCalledTimes(2)
      expect(inspect.mock.calls[0]?.[0]).toBe(wasmMod)
      expect(inspect.mock.calls[1]?.[0]).toBe(http)
    } finally {
      inspect.mockRestore()
    }
  })

  it('runs Blood before and after Hono next without reading either body', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const middleware = loaded.createHonoMiddleware(wasmMod, { requestHeaders: ['x-seen'] })
    const variables = new Map<string, unknown>([['prefix', 'item']])
    const raw = new Request('https://app/items/tea', { method: 'POST', body: 'upload' })
    const read = vi.spyOn(raw.headers, 'get')
    const context = {
      req: { raw, param: () => ({ item: '緑茶' }) },
      get: (name: string) => variables.get(name),
      set: (name: string, value: unknown) => variables.set(name, value),
      finalized: false,
      res: new Response(),
      header(name: string, value?: string, options?: { append?: boolean }) {
        if (value === undefined) this.res.headers.delete(name)
        else if (options?.append) this.res.headers.append(name, value)
        else this.res.headers.set(name, value)
      },
    }
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const next = vi.fn<() => Promise<void>>(async () => {
      started.resolve()
      await resume.promise
      context.res = new Response(raw.body, {
        status: 202,
        headers: { 'x-source': 'store', 'x-chain': 'route' },
      })
      context.finalized = true
    })
    const pending = middleware(context, next)
    await started.promise
    expect(variables.get('label')).toBe('item:緑茶')
    expect(read.mock.calls).toEqual([['x-seen']])
    expect(raw.bodyUsed).toBe(false)
    expect(context.res.headers.has('x-result')).toBe(false)
    resume.resolve()
    expect(await pending).toBeUndefined()
    expect(next).toHaveBeenCalledOnce()
    expect(context.res.bodyUsed).toBe(false)
    expect(context.res.headers.get('x-result')).toBe('store:202')
    expect(context.res.headers.has('x-source')).toBe(false)
    expect(context.res.headers.get('x-chain')).toBe('route, blood')
    expect(await context.res.text()).toBe('upload')

    const local = {
      ...context,
      finalized: false,
      env: { GREETING: 'welcome' },
      req: { ...context.req, raw: new Request('https://app/local') },
    }
    const response = await middleware(local, next)
    expect(await response?.text()).toBe('welcome')
    expect(next).toHaveBeenCalledOnce()
  })

  it('releases a Wasm input when copying fails and preserves the original error', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const memory = new WebAssembly.Memory({ initial: 1 })
    const ptr = memory.buffer.byteLength
    const free = vi.fn<(ptr: number, size: number) => void>(() => {
      throw new Error('cleanup failed')
    })
    const instantiate = vi.spyOn(WebAssembly, 'instantiate').mockResolvedValueOnce({
      exports: { memory, blood_alloc: () => ptr, blood_free: free, wb_handle_rpc: () => undefined },
    })
    try {
      await expect(greet({ name: '茶' }, {}, {})).rejects.toThrow(RangeError)
      expect(free).toHaveBeenCalledExactlyOnceWith(
        ptr,
        new TextEncoder().encode('{"name":"茶"}').length,
      )
    } finally {
      instantiate.mockRestore()
    }
    await expect(greet({ name: 'B' }, {}, { props: { prefix: 'Hello' } })).resolves.toBe(
      'Hello, B!',
    )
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

  it('returns complete UTF-8 context props across the inline reply boundary', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const overhead = JSON.stringify({ prefix: '' }).length
    await Promise.all(
      [4095, 4096, 4097, 4099, 16384].map(async (size) => {
        const prefix = 'a'.repeat(size - overhead - 3) + '茶'
        const props = { prefix }
        expect(new TextEncoder().encode(JSON.stringify(props))).toHaveLength(size)
        await expect(greet({ name: 'Bob' }, {}, { props })).resolves.toBe(`${prefix}, Bob!`)
      }),
    )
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

  it('returns buffered and streamed RPC responses from the embedded Blood bridge', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const greet = loaded.createRpcHandler(wasmMod)
    const ctx = { props: { prefix: 'Hello' } }
    const cancel = vi.fn<(reason: unknown) => void>()
    const input = new ReadableStream<Uint8Array>({ cancel })
    const args = { name: '緑茶', response: true }
    const [buffered, streamed] = await Promise.all([
      greet(args, {}, ctx),
      greet(args, {}, ctx, input),
    ])
    if (!(buffered instanceof Response) || !(streamed instanceof Response))
      throw new Error('Expected RPC responses')
    expect(buffered.status).toBe(201)
    expect(buffered.statusText).toBe('Rendered')
    expect(await buffered.text()).toBe('Hello, 緑茶!')
    expect(streamed.headers.get('content-type')).toBe('application/octet-stream')
    await streamed.body?.cancel('stop')
    expect(cancel).toHaveBeenCalledExactlyOnceWith('stop')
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

  it('preserves byte payloads, delays and status codes on direct Queue imports', async () => {
    const { loaded, wasmMod } = await loadBridge('durable')
    const worker = loaded.createWorker(wasmMod)
    const body = Uint8Array.of(0, 255, 10)
    const send = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const JOBS = { send }
    const submit = async (env: Record<string, unknown>, query = '') => {
      const request = new Request('https://app/enqueue/import' + query, { method: 'POST', body })
      return (await worker.fetch(request, env)).text()
    }
    expect(await submit({})).toBe('-2')
    expect(await submit({ JOBS: {} })).toBe('-2')
    expect(await submit({ JOBS })).toBe('0')
    expect(await submit({ JOBS }, '?later')).toBe('0')
    expect(send.mock.calls).toEqual([
      [body, { contentType: 'bytes' }],
      [body, { contentType: 'bytes', delaySeconds: 30 }],
    ])
    expect(send.mock.contexts[0]).toBe(JOBS)
    send.mockRejectedValueOnce(new Error('queue full'))
    expect(await submit({ JOBS })).toBe('-1')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('uses the same KV namespace for direct and deferred Wasm imports', async () => {
    const { loaded, wasmMod } = await loadBridge('durable')
    const worker = loaded.createWorker(wasmMod)
    const data = Uint8Array.of(0, 255)
    const kv = {
      get: vi.fn<() => Promise<Uint8Array>>().mockResolvedValue(data),
      list: vi.fn<() => Promise<unknown>>().mockResolvedValue({ keys: [{ name: 'now' }] }),
      put: vi
        .fn<(key: string, data: Uint8Array, options?: unknown) => Promise<void>>()
        .mockResolvedValue(undefined),
      delete: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(undefined),
    }
    const pending: Promise<unknown>[] = []
    const send = async (env: Record<string, unknown>) => {
      const request = new Request('https://app/namespace?imports', { method: 'POST', body: data })
      const response = await worker.fetch(request, env, {
        waitUntil(task) {
          pending.push(task)
        },
      })
      const codes: unknown = await response.json()
      return codes
    }
    expect(await send({})).toEqual([-2, -2, -2, -2, -2, -2])
    const inherited = {}
    Object.setPrototypeOf(inherited, { KV: kv })
    expect(await send(inherited)).toEqual([-2, -2, -2, -2, -2, -2])
    expect(pending).toHaveLength(0)
    expect(await send({ KV: kv })).toEqual([0, 2, 3, 0, 0, 0])
    expect(pending).toHaveLength(2)
    await Promise.all(pending)
    expect(kv.get).toHaveBeenCalledExactlyOnceWith('now', { type: 'arrayBuffer' })
    expect(kv.list).toHaveBeenCalledExactlyOnceWith({ prefix: 'n' })
    expect(kv.put.mock.calls).toEqual([
      ['now', data, { expirationTtl: 60 }],
      ['later', data, {}],
    ])
    expect(kv.delete.mock.calls).toEqual([['now'], ['old']])
    const read = (value: ArrayBuffer | null, name: string) =>
      send({
        KV: {
          ...kv,
          get: () => Promise.resolve(value),
          list: () => Promise.resolve({ keys: [{ name }] }),
        },
      })
    expect(await read(null, 'n')).toEqual([0, -1, 1, 0, 0, 0])
    expect(await read(new ArrayBuffer(0), 'n'.repeat(64))).toEqual([0, 0, 64, 0, 0, 0])
    expect(await read(new ArrayBuffer(65), 'n'.repeat(65))).toEqual([0, -68, -68, 0, 0, 0])
    await Promise.all(pending)
  })

  it('keeps an instance for the next event, and drops one whose event failed', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const worker = loaded.createWorker(wasmMod)
    const instantiate = vi.spyOn(WebAssembly, 'instantiate')
    const greet = async (GREETING: string) => {
      const response = await worker.fetch(new Request('https://app/'), { GREETING })
      return response.text()
    }
    try {
      expect(await greet('A')).toBe('{"message":"A"}')
      expect(await greet('B')).toBe('{"message":"B"}')
      expect(instantiate).toHaveBeenCalledTimes(1)
      const event = { cron: '* * * * *', scheduledTime: 1 }
      await expect(worker.scheduled(event, {})).rejects.toThrow('does not export')
      expect(instantiate).toHaveBeenCalledTimes(1)
      expect(await greet('C')).toBe('{"message":"C"}')
      expect(instantiate).toHaveBeenCalledTimes(2)
    } finally {
      instantiate.mockRestore()
    }
  })

  it('reports the CPU warning of the runtime, in this event only', async () => {
    const { loaded, wasmMod } = await loadBridge('http')
    const unsignaled = loaded.createWorker(wasmMod)
    const url = 'https://app/cpu'
    expect((await unsignaled.fetch(new Request(url), {})).status).toBe(500)

    const signaled = addCpuSignal(readFileSync(wasmPaths.http))
    const worker = loaded.createWorker(await WebAssembly.compile(Uint8Array.from(signaled)))
    const create = WebAssembly.instantiate.bind(WebAssembly)
    const memories: WebAssembly.Memory[] = []
    const instantiate = vi
      .spyOn(WebAssembly, 'instantiate')
      .mockImplementation(async (module: WebAssembly.Module, imports) => {
        const instance = await create(module, imports)
        const { memory } = instance.exports
        if (memory instanceof WebAssembly.Memory) memories.push(memory)
        return instance
      })
    // What the runtime does when it warns.
    const warn = (signal: number) => ({
      WARN: { now: () => new Uint32Array(memories[0].buffer, 0, 1).fill(signal).length },
    })
    try {
      expect(await (await worker.fetch(new Request(url), warn(24))).json()).toEqual([false, true])
      expect(await (await worker.fetch(new Request(url), warn(0))).json()).toEqual([false, false])
      expect(memories).toHaveLength(1)
    } finally {
      instantiate.mockRestore()
    }
  })

  it('writes a suspended KV result into the current Wasm memory after growth', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const worker = loaded.createWorker(wasmMod)
    const instantiate = vi.spyOn(WebAssembly, 'instantiate')
    const data = Uint8Array.of(0, 255, 18, 39)
    const get = vi.fn<() => Promise<ReadableStream<Uint8Array>>>(async () => {
      const instance = instantiate.mock.results[0]
      if (instance.type !== 'return') throw new Error('Missing Wasm instance')
      const { memory } = (await instance.value).exports
      if (!(memory instanceof WebAssembly.Memory)) throw new Error('Missing Wasm memory')
      memory.grow(1)
      return new Blob([data]).stream()
    })
    try {
      const unused = vi.fn<() => void>()
      const response = await worker.fetch(new Request('https://app/kv/key'), {
        KV: { get, put: unused, delete: unused, list: unused },
      })
      expect(get).toHaveBeenCalledExactlyOnceWith('key', { type: 'stream' })
      expect(response.status).toBe(200)
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(data)
    } finally {
      instantiate.mockRestore()
    }
  })

  it('links only requested JSPI imports and isolates each invocation', async () => {
    const { loaded, wasmMod } = await loadBridge()
    const worker = loaded.createWorker(wasmMod)
    const imports = new Set(WebAssembly.Module.imports(wasmMod).map(({ name }) => name))
    const inspect = vi.spyOn(WebAssembly.Module, 'imports')
    const instantiate = vi.spyOn(WebAssembly, 'instantiate')
    try {
      await Promise.all(
        ['A', 'B'].map(async (message) => {
          const res = await worker.fetch(new Request('https://app/'), { GREETING: message })
          expect(await res.json()).toEqual({ message })
        }),
      )
      const links = instantiate.mock.calls.map(([, args]) =>
        Object.entries(args?.env ?? {}).filter(([, fn]) => fn instanceof WebAssembly.Suspending),
      )
      expect(inspect).toHaveBeenCalledExactlyOnceWith(wasmMod)
      expect(links).toHaveLength(2)
      for (const entries of links) {
        expect(entries.length).toBeGreaterThan(0)
        for (const [name] of entries) expect(imports.has(name)).toBe(true)
      }
      expect(links[0][0][1]).not.toBe(links[1][0][1])
    } finally {
      instantiate.mockRestore()
      inspect.mockRestore()
    }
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

  it('reads the CPU warning of its own event only', async () => {
    const { loaded } = await loadBridge('http')
    const module = new WebAssembly.Module(
      Uint8Array.from(addCpuSignal(readFileSync(wasmPaths.http))),
    )
    const instantiate = vi.spyOn(WebAssembly, 'instantiate')
    // The runtime writes the warning into the same cell.
    const now = async () => {
      const made: unknown = await instantiate.mock.results[0]?.value
      if (made instanceof WebAssembly.Instance) cpuSignal(made.exports)?.fill(1)
    }
    try {
      const worker = loaded.createWorker(module)
      const ask = async (): Promise<unknown> =>
        (await worker.fetch(new Request('https://app/cpu'), { WARN: { now } })).json()
      expect(await ask()).toEqual([false, true])
      expect(await ask()).toEqual([false, true])
      expect(instantiate).toHaveBeenCalledOnce()
    } finally {
      instantiate.mockRestore()
    }
  })

  it('reaches the handlers of wb_main from classes that JavaScript writes', async () => {
    const { loaded, wasmMod } = await loadBridge('app')
    await expect(loaded.createRpcHandler(wasmMod)('Ada', {}, {})).resolves.toBe('hello Ada')
    const put = vi.fn<() => Promise<void>>().mockResolvedValue()
    const unused = vi.fn<() => void>()
    const KV = { put, get: unused, delete: unused, list: unused }
    const state = { id: { toString: () => 'a'.repeat(64) } }
    await loaded.createDurableObjectAlarm(wasmMod)(undefined, { KV }, state)
    expect(put).toHaveBeenCalledOnce()
    const options = { requestHeaders: ['x-seen'] }
    const fetchObject = loaded.createDurableObjectFetch(wasmMod, 'Counter', options)
    const headers = { 'x-seen': '1', authorization: 'secret' }
    const response = await fetchObject(new Request('https://object/', { headers }), {}, state)
    expect(await response.json()).toEqual(['x-seen'])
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
    const onRequest = loaded.createPagesFunction(wasmMod, { requestHeaders: ['x-seen'] })
    const read: unknown[] = []
    const invoke = (message: string, method = 'GET') => {
      const request = new Request('https://pages.example/', { method })
      read.push(vi.spyOn(request.headers, 'get').mock.calls)
      return onRequest({
        request,
        env: { GREETING: message },
        params: {},
        functionPath: '/',
        next() {
          throw new Error('Unexpected middleware call')
        },
      })
    }
    const [a, b, head] = await Promise.all([invoke('雪'), invoke('茶'), invoke('head', 'HEAD')])
    expect(await a.json()).toMatchObject({ message: '雪' })
    expect(await b.json()).toMatchObject({ message: '茶' })
    expect(head.status).toBe(405)
    expect(head.body).toBeNull()
    expect(read).toEqual([[['x-seen']], [['x-seen']], [['x-seen']]])
  })
})

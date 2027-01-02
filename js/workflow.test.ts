import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Invocation, json, MissingBinding } from './invocation.ts'
import {
  runWorkflowCall,
  WorkflowSubscriptions,
  WORKFLOW_MAX_BATCH,
  WORKFLOW_MAX_RETENTION_MS,
  WORKFLOW_MAX_RETRIES,
  WORKFLOW_MAX_WAIT_MS,
  workflowEvent,
  type WorkflowRun,
  type WorkflowStepLike,
} from './workflow.ts'

const binding = { binding: 'FLOW' }
const empty = new Uint8Array()
const text = (s: string) => new TextEncoder().encode(s)

function setup() {
  const instance = {
    id: 'task_1',
    status: vi.fn<() => Promise<unknown>>().mockResolvedValue({ status: 'waitingForPause' }),
    sendEvent: vi.fn<(event: unknown) => Promise<void>>(),
    pause: vi.fn<() => Promise<void>>(),
    resume: vi.fn<() => Promise<void>>(),
    terminate: vi.fn<() => Promise<void>>(),
    delete: vi.fn<() => Promise<void>>(),
    restart: vi.fn<() => Promise<void>>(),
  }
  const flow = {
    create: vi.fn<(value: unknown) => Promise<typeof instance>>().mockResolvedValue(instance),
    get: vi.fn<(value: unknown) => Promise<typeof instance>>().mockResolvedValue(instance),
    createBatch: vi.fn<(batch: unknown) => Promise<unknown>>(),
    deleteBatch: vi.fn<(ids: string[]) => Promise<unknown>>(),
  }
  const ctx = new Invocation({ FLOW: flow })
  const run = (op: string, args: Record<string, unknown>, body: Uint8Array = empty) =>
    runWorkflowCall(`workflow.${op}`, args, body, ctx)
  return { instance, flow, run }
}

function subscriptions() {
  const ctx = new Invocation({})
  const next = vi.fn<() => Promise<unknown>>()
  const close = vi.fn<() => void>()
  const source = Object.assign(vi.fn(), { next, [Symbol.dispose]: close })
  const subscribe = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue(source)
  const handle = ctx.save({ id: 'job', subscribe }).id
  const group = new WorkflowSubscriptions()
  const open = (options: unknown = {}) =>
    group.run('workflow.subscription.open', { handle }, json(options), ctx)
  const read = (id = 1) => group.run('workflow.subscription.next', { id }, empty, ctx)
  const stop = (id = 1) => group.run('workflow.subscription.close', { id }, empty, ctx)
  return { group, open, read, stop, subscribe, next, close }
}

describe('Workflow subscriptions', () => {
  const event = { instanceId: 'job', eventId: 7, timestamp: 234, type: 'workflow_started' }

  it('reads one event per call, disposes RPC results and stops at EOF', async () => {
    const { group, open, read, stop, subscribe, next, close } = subscriptions()
    const options = { filter: ['workflow_started'], cursor: 6 }
    expect(await open(options)).toEqual(json({ id: 1 }))
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(options)
    const dispose = vi.fn<() => void>()
    next.mockResolvedValueOnce({
      done: false,
      value: { ...event, params: undefined },
      [Symbol.dispose]: dispose,
    })
    next.mockResolvedValueOnce({ done: true })
    expect(await read()).toEqual(json(event))
    expect(dispose).toHaveBeenCalledOnce()
    expect(await read()).toEqual(json(null))
    expect(await read()).toEqual(json(null))
    expect(next).toHaveBeenCalledTimes(2)
    await stop()
    await expect(read()).rejects.toThrow('Unknown Workflow subscription')
    group.dispose()
    expect(close).toHaveBeenCalledOnce()
  })

  it('releases independent subscriptions after an early exit and a rejected read', async () => {
    const { group, open, read, stop, subscribe, next, close } = subscriptions()
    const early = vi.fn<() => void>()
    subscribe.mockResolvedValueOnce({ next, [Symbol.dispose]: early })
    await open()
    await open()
    await stop()
    expect(early).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
    next.mockRejectedValueOnce(new Error('interrupted'))
    await expect(read(2)).rejects.toThrow('interrupted')
    group.dispose()
    group.dispose()
    expect(close).toHaveBeenCalledOnce()
    expect(early).toHaveBeenCalledOnce()
  })

  it('rejects malformed options and closes an unreadable RPC resource', async () => {
    const { open, subscribe, close } = subscriptions()
    const invalid = [
      { cursor: -1 },
      { cursor: 0.5 },
      { filter: 'step_started' },
      { filter: [null] },
    ]
    await Promise.all(invalid.map((options) => expect(open(options)).rejects.toThrow(TypeError)))
    expect(subscribe).not.toHaveBeenCalled()
    subscribe.mockResolvedValueOnce({ [Symbol.dispose]: close })
    await expect(open()).rejects.toThrow(TypeError)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([{ instanceId: 'other' }, { eventId: 6 }, { eventId: 5 }, { timestamp: -1 }])(
    'refuses an event outside the requested sequence %o',
    async (changes) => {
      const { open, read, stop, next } = subscriptions()
      await open({ cursor: 6 })
      next.mockResolvedValueOnce({ done: false, value: { ...event, ...changes } })
      await expect(read()).rejects.toThrow('Invalid Workflow subscription event')
      await stop()
    },
  )
})

describe('runWorkflowCall', () => {
  it('keeps Workflow limits in sync with Blood', () => {
    const source = readFileSync(
      new URL('../pkg/workers/src/host/workflow.blood', import.meta.url),
      'utf8',
    )
    const limit = /pub const WORKFLOW_MAX_WAIT_MS: u64 = ([\d_]+)/u.exec(source)
    expect(Number(limit?.[1].replaceAll('_', ''))).toBe(WORKFLOW_MAX_WAIT_MS)
    const retries = /pub const WORKFLOW_MAX_RETRIES: u32 = ([\d_]+)/u.exec(source)
    expect(Number(retries?.[1].replaceAll('_', ''))).toBe(WORKFLOW_MAX_RETRIES)
    const retention = /pub const WORKFLOW_MAX_RETENTION_MS: u64 = ([\d_]+)/u.exec(source)
    expect(Number(retention?.[1].replaceAll('_', ''))).toBe(WORKFLOW_MAX_RETENTION_MS)
    const batch = /pub const WORKFLOW_MAX_BATCH: u64 = ([\d_]+)/u.exec(source)
    expect(Number(batch?.[1].replaceAll('_', ''))).toBe(WORKFLOW_MAX_BATCH)
  })

  it('uses only the requested method with its original workflow receiver', async () => {
    const { instance } = setup()
    const flow = {
      id: instance.id,
      get(id: string) {
        return id === this.id ? instance : undefined
      },
    }
    const ctx = new Invocation({ FLOW: flow })
    expect(await runWorkflowCall('workflow.get', binding, text(flow.id), ctx)).toEqual(
      json({ id: flow.id, handle: 1 }),
    )
  })

  it('preserves individual retention settings without changing unset defaults', async () => {
    const { flow, instance, run } = setup()
    await run(
      'create',
      binding,
      json({ retention: { successRetention: 0, errorRetention: 86_400_000 } }),
    )
    expect(flow.create).toHaveBeenCalledExactlyOnceWith({
      retention: { successRetention: 0, errorRetention: 86_400_000 },
    })
    flow.createBatch.mockResolvedValue({
      created: [instance, { ...instance, id: 'other' }],
      errors: [],
    })
    await run(
      'createBatch',
      binding,
      json([{}, { retention: { errorRetention: WORKFLOW_MAX_RETENTION_MS } }]),
    )
    expect(flow.createBatch).toHaveBeenCalledExactlyOnceWith({
      instances: [{}, { retention: { errorRetention: WORKFLOW_MAX_RETENTION_MS } }],
    })
  })

  it('validates every retention policy before creating a single instance', async () => {
    const { flow, run } = setup()
    const invalid = [null, '1 day']
    const policies = [
      null,
      [],
      true,
      { success_ms: 0 },
      ...invalid.flatMap((ms) => [{ successRetention: ms }, { errorRetention: ms }]),
    ]
    await Promise.all(
      policies.map(async (retention) => {
        await expect(run('create', binding, json({ retention }))).rejects.toThrow(TypeError)
        await expect(run('createBatch', binding, json([{}, { retention }]))).rejects.toThrow(
          TypeError,
        )
      }),
    )
    expect(flow.create).not.toHaveBeenCalled()
    expect(flow.createBatch).not.toHaveBeenCalled()
  })

  it('forwards step retry policy, per-attempt timeout and sensitivity without overriding defaults', async () => {
    const ctx = new Invocation({})
    const perform = vi.fn<WorkflowStepLike['do']>().mockResolvedValue(42)
    const execute = vi.fn<NonNullable<WorkflowRun['execute']>>()
    ctx.workflow = { step: { do: perform }, execute }
    const run = (config?: unknown) =>
      runWorkflowCall('workflow.step', { name: 'load', config }, json(false), ctx)
    await Promise.all([
      ...[
        null,
        false,
        {},
        { delay: 1 },
        { limit: 1 },
        { limit: 0, delay: false },
        { limit: 3, delay: 1, backoff: 'fast' },
        ...[0.1].map((limit) => ({ limit, delay: 0 })),
        ...[0.1, 2 ** 53].map((delay) => ({ limit: 0, delay })),
      ].map(async (retries) => expect(run({ retries })).rejects.toThrow(TypeError)),
      ...[0.1, 2 ** 53, '5 minutes'].map(async (timeout) =>
        expect(run({ timeout })).rejects.toThrow(TypeError),
      ),
      expect(run({ sensitive: true })).rejects.toThrow(TypeError),
      expect(run([])).rejects.toThrow(TypeError),
      expect(run(null)).rejects.toThrow(TypeError),
    ])
    expect(perform).not.toHaveBeenCalled()
    expect(await run()).toEqual(json(42))
    expect(perform).toHaveBeenCalledExactlyOnceWith('load', expect.any(Function))
    const disabled = { retries: { limit: 0, delay: 0 } }
    await run(disabled)
    expect(perform).toHaveBeenLastCalledWith('load', disabled, expect.any(Function))
    await Promise.all(
      ['constant', 'linear', 'exponential'].map(async (backoff) => {
        const config = {
          retries: { limit: WORKFLOW_MAX_RETRIES, delay: 20, backoff },
          timeout: 1,
          sensitive: 'output',
        }
        await run(config)
        expect(perform).toHaveBeenCalledWith('load', config, expect.any(Function))
      }),
    )
    expect(execute).not.toHaveBeenCalled()
  })

  it('requires the rollback export only when registering compensation', async () => {
    const ctx = new Invocation({})
    const perform = vi.fn<WorkflowStepLike['do']>().mockResolvedValue(null)
    const execute = vi.fn<NonNullable<WorkflowRun['execute']>>()
    const rollback = vi.fn<NonNullable<WorkflowRun['rollback']>>().mockResolvedValue(null)
    const input = { order: 'tea' }
    const register = (policy: unknown) =>
      runWorkflowCall('workflow.step', { name: 'reserve', rollback: policy }, json(input), ctx)
    ctx.workflow = { step: { do: perform }, execute }
    await expect(register({})).rejects.toThrow(MissingBinding)
    ctx.workflow = { step: { do: perform }, execute, rollback }
    await expect(register({ sensitive: 'output' })).rejects.toThrow(TypeError)
    await expect(register({ retries: { delay: 100 } })).rejects.toThrow(TypeError)
    expect(perform).not.toHaveBeenCalled()
    const policy = { retries: { limit: 1, delay: 20 }, timeout: 2000 }
    expect(await register(policy)).toEqual(json(null))
    const options = perform.mock.calls[0]?.[3]
    if (!options) throw new Error('Missing rollback options')
    expect(options.rollbackConfig).toEqual(policy)
    expect(rollback).not.toHaveBeenCalled()
    const original = { step: { name: 'reserve', count: 2 }, attempt: 3 }
    const error = new RangeError('canceled')
    const reason = { name: 'RangeError', message: 'canceled' }
    await options.rollback({ ctx: original, error, output: null })
    expect(rollback).toHaveBeenLastCalledWith(
      { input, error: reason, output: { value: null } },
      original,
    )
    await options.rollback({ ctx: original, error, output: undefined })
    expect(rollback).toHaveBeenLastCalledWith({ input, error: reason, output: null }, original)
    rollback.mockRejectedValueOnce(new Error('unavailable'))
    await expect(options.rollback({ ctx: original, error, output: 12 })).rejects.toThrow(
      'unavailable',
    )
    expect(execute).not.toHaveBeenCalled()
  })

  it('routes relative sleeps and absolute deadlines without a step callback export', async () => {
    const ctx = new Invocation({})
    const perform = vi.fn<WorkflowStepLike['do']>()
    const sleep = vi.fn<NonNullable<WorkflowStepLike['sleep']>>().mockResolvedValue()
    const sleepUntil = vi.fn<NonNullable<WorkflowStepLike['sleepUntil']>>().mockResolvedValue()
    const run = (op: string, value: unknown) =>
      runWorkflowCall(`workflow.${op}`, { name: 'delay' }, json(value), ctx)
    ctx.workflow = { step: { do: perform } }
    await expect(run('sleep', 1)).rejects.toThrow(MissingBinding)
    await expect(run('step', null)).rejects.toThrow(MissingBinding)
    const step = { do: perform, sleep, sleepUntil }
    ctx.workflow = { step }
    await Promise.all([
      ...[0.5, '1s', null].map(async (value) =>
        expect(run('sleep', value)).rejects.toThrow(TypeError),
      ),
      ...[1.5].map(async (value) => expect(run('sleepUntil', value)).rejects.toThrow(TypeError)),
    ])
    expect(sleep).not.toHaveBeenCalled()
    expect(sleepUntil).not.toHaveBeenCalled()
    expect(await run('sleep', WORKFLOW_MAX_WAIT_MS)).toEqual(empty)
    expect(sleep).toHaveBeenCalledExactlyOnceWith('delay', WORKFLOW_MAX_WAIT_MS)
    const at = 2_000_000_000_000
    expect(await run('sleepUntil', at)).toEqual(empty)
    expect(sleepUntil).toHaveBeenCalledExactlyOnceWith('delay', at)
    expect(sleep.mock.contexts).toEqual([step])
    expect(sleepUntil.mock.contexts).toEqual([step])
    sleepUntil.mockRejectedValueOnce(new Error('in the past'))
    await expect(run('sleepUntil', 1)).rejects.toThrow('in the past')
    expect(perform).not.toHaveBeenCalled()
  })

  it('waits for matching typed events with default or explicit timeouts', async () => {
    const ctx = new Invocation({})
    const signal = { type: 'approval', timestamp: new Date(123), payload: { accepted: true } }
    const waitForEvent = vi
      .fn<NonNullable<WorkflowStepLike['waitForEvent']>>()
      .mockResolvedValue(signal)
    const execute = vi.fn<NonNullable<WorkflowRun['execute']>>()
    const wait = (timeout?: number) =>
      runWorkflowCall(
        'workflow.waitForEvent',
        { name: 'wait' },
        json({ type: signal.type, timeout }),
        ctx,
      )
    await expect(wait()).rejects.toThrow(MissingBinding)
    ctx.workflow = { step: { do: vi.fn<WorkflowStepLike['do']>(), waitForEvent }, execute }
    await Promise.all(
      [1000.1].map(async (ms) => expect(wait(ms)).rejects.toThrow('Invalid event timeout')),
    )
    expect(waitForEvent).not.toHaveBeenCalled()
    const expected = json({ event_type: 'approval', timestamp_ms: 123, payload: signal.payload })
    expect(await wait()).toEqual(expected)
    expect(waitForEvent).toHaveBeenCalledExactlyOnceWith('wait', { type: 'approval' })
    expect(await wait(1000)).toEqual(expected)
    expect(waitForEvent).toHaveBeenLastCalledWith('wait', { type: 'approval', timeout: 1000 })
    expect(await wait(WORKFLOW_MAX_WAIT_MS)).toEqual(expected)
    expect(execute).not.toHaveBeenCalled()
    waitForEvent
      .mockResolvedValueOnce({ ...signal, type: 'other' })
      .mockResolvedValueOnce({ ...signal, timestamp: new Date(NaN) })
      .mockRejectedValueOnce(Object.assign(new Error('expired'), { name: 'WorkflowTimeoutError' }))
      .mockRejectedValueOnce(new Error('stopped'))
    await expect(wait()).rejects.toThrow('Invalid Workflow event')
    await expect(wait()).rejects.toThrow('Invalid Workflow event')
    await expect(wait()).rejects.toMatchObject({ name: 'TimeoutError' })
    await expect(wait()).rejects.toThrow('stopped')
  })

  it('preserves event identity, creation time, optional schedule and JSON payload', () => {
    const event = {
      instanceId: 'daily-1',
      workflowName: 'daily',
      timestamp: new Date(42),
      payload: false,
    }
    expect(workflowEvent(event)).toEqual({
      instance_id: 'daily-1',
      workflow_name: 'daily',
      timestamp_ms: 42,
      payload: false,
      schedule: null,
    })
    expect(
      workflowEvent({ ...event, schedule: { cron: '0 0 * * *', scheduledTime: 30 } }).schedule,
    ).toEqual({ cron: '0 0 * * *', scheduled_time_ms: 30 })
  })

  it('sends only valid step names and inputs to the active Workflow engine', async () => {
    const ctx = new Invocation({})
    const start = (name: unknown, input = json({ n: 42 })) =>
      runWorkflowCall('workflow.step', { name }, input, ctx)
    await expect(start('step')).rejects.toThrow(MissingBinding)
    const perform = vi
      .fn<WorkflowStepLike['do']>()
      .mockImplementation((...args: Parameters<WorkflowStepLike['do']>) => {
        const name = args[0]
        const callback = args.length === 2 ? args[1] : args[2]
        return callback({ step: { name, count: 3 }, attempt: 2 })
      })
    const execute = vi.fn<NonNullable<WorkflowRun['execute']>>().mockResolvedValue('result')
    ctx.workflow = { step: { do: perform }, execute }
    const longest = '🍵'.repeat(128)
    await Promise.all([false].map(async (name) => expect(start(name)).rejects.toThrow(TypeError)))
    await expect(start('ok', text('9007199254740993'))).rejects.toThrow(TypeError)
    expect(perform).not.toHaveBeenCalled()
    expect(await start(longest)).toEqual(json('result'))
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      { n: 42 },
      { step: { name: longest, count: 3 }, attempt: 2 },
    )
  })

  it('never turns an invalid restart target into a full restart', async () => {
    const { instance, run } = setup()
    await run('get', binding, text('task_1'))
    const target = { handle: 1, name: '合計', count: 3, step_type: 'do' }
    const restart = (fields: Record<string, unknown>) =>
      run('restartFrom', { ...target, ...fields })
    await Promise.all([
      ...[0.5, undefined].map(async (count) =>
        expect(restart({ count })).rejects.toThrow(TypeError),
      ),
      ...['task', 'sleepUntil', undefined].map(async (step_type) =>
        expect(restart({ step_type })).rejects.toThrow(TypeError),
      ),
      ...[undefined].map(async (name) => expect(restart({ name })).rejects.toThrow(TypeError)),
    ])
    expect(instance.restart).not.toHaveBeenCalled()
    await Promise.all(
      ['do', 'sleep', 'waitForEvent'].map(async (type) => {
        expect(await restart({ step_type: type })).toEqual(empty)
        expect(instance.restart).toHaveBeenCalledWith({
          from: { name: target.name, count: 3, type },
        })
      }),
    )
    expect(instance.restart.mock.contexts).toEqual([instance, instance, instance])
    instance.restart.mockRejectedValueOnce(new Error('step not found'))
    await expect(restart({})).rejects.toThrow('step not found')
    expect(instance.restart).toHaveBeenCalledTimes(4)
    expect(await run('terminateWithRollback', { handle: 1 })).toEqual(empty)
    expect(instance.terminate).toHaveBeenCalledExactlyOnceWith({ rollback: true })
    expect(instance.terminate.mock.contexts).toEqual([instance])
  })

  it('saves invocation-local instances, forwards JSON events and awaits controls', async () => {
    const { instance, flow, run } = setup()
    const params = { label: '東京', nested: [true, null, 42] }
    const handle = { handle: 1 }
    expect(await run('create', binding, json({ params }))).toEqual(
      json({ id: 'task_1', ...handle }),
    )
    expect(flow.create).toHaveBeenCalledWith({ params })
    expect(await run('status', handle)).toEqual(json({ status: 'waitingForPause' }))
    await run('sendEvent', { ...handle, event_type: 'step-2' }, json(params))
    expect(instance.sendEvent).toHaveBeenCalledWith({ type: 'step-2', payload: params })
    await Promise.all(
      (['pause', 'resume', 'terminate', 'restart'] as const).map(async (action) => {
        expect(await run(action, handle)).toEqual(empty)
        expect(instance[action].mock.contexts).toEqual([instance])
      }),
    )
    instance.pause.mockRejectedValueOnce(new Error('already paused'))
    await expect(run('pause', handle)).rejects.toThrow('already paused')
    await expect(setup().run('pause', handle)).rejects.toThrow('Unknown value')
    await expect(run('cancel', handle)).rejects.toThrow('Unknown workflow operation')
  })

  it('resolves each workflow control once and preserves its receiver', async () => {
    const { instance, run } = setup()
    await run('get', binding, text('task_1'))
    const { status, pause } = instance
    const getStatus = vi.fn<() => typeof status>(() => status)
    const getPause = vi.fn<() => typeof pause>(() => pause)
    Object.defineProperties(instance, { status: { get: getStatus }, pause: { get: getPause } })
    await run('status', { handle: 1 })
    expect(getStatus).toHaveBeenCalledOnce()
    expect(status.mock.contexts).toEqual([instance])
    await run('pause', { handle: 1 })
    expect(getPause).toHaveBeenCalledOnce()
    expect(pause.mock.contexts).toEqual([instance])
  })

  it('deletes only the named instance and awaits per-instance batch results', async () => {
    const { instance, flow, run } = setup()
    await run('get', binding, text('task_1'))
    await expect(run('delete', { handle: 1, id: 'wrong' })).rejects.toThrow(
      'Unexpected workflow instance ID',
    )
    expect(instance.delete).not.toHaveBeenCalled()
    expect(await run('delete', { handle: 1, id: instance.id })).toEqual(empty)
    expect(instance.delete.mock.contexts).toEqual([instance])
    const result = {
      deleted: [{ id: 'ok' }],
      errors: [{ id: 'none', code: 10400, message: 'missing' }],
    }
    flow.deleteBatch.mockResolvedValueOnce(result)
    await expect(run('deleteBatch', { ...binding, ids: ['ok', null] })).rejects.toThrow(TypeError)
    const ids = ['none', 'ok']
    expect(await run('deleteBatch', { ...binding, ids })).toEqual(json(result))
    expect(flow.deleteBatch).toHaveBeenCalledExactlyOnceWith(ids)
  })

  it('rejects unsafe parameters and event payloads before calling the binding', async () => {
    const { instance, flow, run } = setup()
    await Promise.all(
      ['9007199254740993', '-9007199254740993', '1e999'].map(async (value) => {
        const params = `{"ids":[${value}]}`
        const item = `{"params":${params}}`
        await expect(run('create', binding, text(item))).rejects.toThrow(TypeError)
        await expect(run('createBatch', binding, text(`[{},${item}]`))).rejects.toThrow(TypeError)
      }),
    )
    expect(flow.create).not.toHaveBeenCalled()
    expect(flow.createBatch).not.toHaveBeenCalled()
    await run('get', binding, text('task_1'))
    const args = { handle: 1, event_type: 'start' }
    await expect(run('sendEvent', args, text('{"id":9007199254740993}'))).rejects.toThrow(TypeError)
    expect(instance.sendEvent).not.toHaveBeenCalled()
    const payload = { safe: Number.MAX_SAFE_INTEGER, id: '9007199254740993' }
    await run('sendEvent', args, json(payload))
    expect(instance.sendEvent).toHaveBeenCalledExactlyOnceWith({ type: 'start', payload })
  })

  it('returns only plain JSON workflow outputs, preserving missing fields and explicit nulls', async () => {
    const { instance, run } = setup()
    await run('get', binding, text('task_1'))
    const status = () => run('status', { handle: 1 })
    await Promise.all(
      [Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, new Date(), undefined].map(async (id) => {
        const scoped = setup()
        await scoped.run('get', binding, text('task_1'))
        scoped.instance.status.mockResolvedValueOnce({ status: 'complete', output: { id } })
        await expect(scoped.run('status', { handle: 1 })).rejects.toThrow(TypeError)
      }),
    )
    const complete = { status: 'complete', output: null }
    instance.status.mockResolvedValueOnce({ ...complete, error: undefined })
    expect(await status()).toEqual(json(complete))
    const failed = {
      status: 'errored',
      error: { name: 'Error', message: 'boom' },
      rollback: { outcome: 'complete' },
    }
    instance.status.mockResolvedValueOnce(failed)
    expect(await status()).toEqual(json(failed))
  })

  it('sends shared parameters once and keeps generated IDs and partial failures', async () => {
    const { flow, instance, run } = setup()
    const params = { label: '共有' }
    const errors = [{ index: 0, id: 'other', code: 10002, message: 'invalid' }]
    flow.createBatch.mockResolvedValue({ created: [instance], errors })
    const options = { count: 2, params, retention: { successRetention: 1234 } }
    expect(await run('createBatch', binding, json(options))).toEqual(
      json({ created: [{ id: 'task_1', handle: 1 }], errors }),
    )
    expect(flow.createBatch).toHaveBeenCalledExactlyOnceWith({
      count: 2,
      params,
      retention: { successRetention: 1234 },
    })
    await run('pause', { handle: 1 })
    expect(instance.pause).toHaveBeenCalledOnce()
    await expect(run('createBatch', binding, json({ count: 1 }))).rejects.toThrow('batch result')
  })

  it('rejects invalid batch counts and mixed request forms before creating instances', async () => {
    const { flow, run } = setup()
    const invalid = [
      ...[null, 1.5, '2'].map((count) => ({ count })),
      { count: 1, id: 'fixed' },
      { count: 2, instances: [{}, {}] },
    ]
    await Promise.all(
      invalid.map((item) =>
        expect(run('createBatch', binding, json(item))).rejects.toThrow(TypeError),
      ),
    )
    expect(flow.createBatch).not.toHaveBeenCalled()
  })

  it('uses the instances batch form and keeps partial failures and usable handles', async () => {
    const { instance, flow, run } = setup()
    const instances = [{ id: 'task_1' }, { params: { n: 1 } }]
    const errors = [{ index: 1, code: 10002, message: 'invalid' }]
    flow.createBatch.mockResolvedValueOnce({ created: [instance], errors })
    expect(await run('createBatch', binding, json(instances))).toEqual(
      json({ created: [{ id: 'task_1', handle: 1 }], errors }),
    )
    expect(flow.createBatch).toHaveBeenCalledWith({ instances })
    await run('pause', { handle: 1 })
    expect(instance.pause).toHaveBeenCalledOnce()
    flow.createBatch.mockResolvedValueOnce({ created: [], errors: [...errors, ...errors] })
    await expect(run('createBatch', binding, json(instances))).rejects.toThrow('Duplicate')
    flow.createBatch.mockResolvedValueOnce({ created: [], errors })
    await expect(run('createBatch', binding, json(instances))).rejects.toThrow('batch result')
  })

  it('matches created IDs to the successful positions even when errors arrive out of order', async () => {
    const { instance, flow, run } = setup()
    const request = json([{ id: 'first' }, { id: 'task_1' }, { id: 'third' }, { id: 'last' }])
    const last = { ...instance, id: 'last' }
    const errors = [
      { index: 2, id: 'third', code: 10405, message: 'exists' },
      { index: 0, id: 'first', code: 10405, message: 'exists' },
    ]
    flow.createBatch.mockResolvedValueOnce({ created: [last, instance], errors })
    await expect(run('createBatch', binding, request)).rejects.toThrow(
      'Unexpected workflow instance ID',
    )
    flow.createBatch.mockResolvedValueOnce({ created: [instance, last], errors })
    expect(await run('createBatch', binding, request)).toEqual(
      json({
        created: [
          { id: 'task_1', handle: 1 },
          { id: 'last', handle: 2 },
        ],
        errors,
      }),
    )
  })

  it('registers no handles for an invalid instance, mismatched ID or malformed batch', async () => {
    const { instance, flow, run } = setup()
    await expect(run('get', binding, text('other'))).rejects.toThrow(
      'Unexpected workflow instance ID',
    )
    await expect(run('create', binding, json({ id: 'other' }))).rejects.toThrow(
      'Unexpected workflow instance ID',
    )
    const request = json([{}, {}])
    flow.createBatch.mockResolvedValueOnce({ created: [instance, { id: 'another' }], errors: [] })
    await expect(run('createBatch', binding, request)).rejects.toThrow('Invalid workflow instance')
    flow.createBatch.mockResolvedValueOnce({ created: [instance, instance], errors: [] })
    await expect(run('createBatch', binding, request)).rejects.toThrow(
      'Duplicate created workflow ID',
    )
    flow.createBatch.mockResolvedValueOnce({
      created: [instance],
      errors: [{ index: 0, id: 'other', code: 10405, message: 'exists' }],
    })
    await expect(run('createBatch', binding, json([{ id: 'first' }, {}]))).rejects.toThrow(
      'Unexpected workflow batch error ID',
    )
    await expect(run('pause', { handle: 1 })).rejects.toThrow('Unknown value')
    expect(instance.pause).not.toHaveBeenCalled()
    expect(await run('get', binding, text('task_1'))).toEqual(json({ id: 'task_1', handle: 1 }))
  })

  it.each([-1, 2 ** 32, 1.5])(
    'rejects batch error code %s before saving any instances',
    async (code) => {
      const { instance, flow, run } = setup()
      flow.createBatch.mockResolvedValueOnce({
        created: [instance],
        errors: [{ index: 1, code, message: 'oops' }],
      })
      await expect(run('createBatch', binding, json([{}, {}]))).rejects.toThrow(
        'Invalid workflow batch error',
      )
      expect(await run('get', binding, text('task_1'))).toEqual(json({ id: 'task_1', handle: 1 }))
    },
  )

  it('rejects invalid arguments before invoking the binding', async () => {
    const { flow, instance, run } = setup()
    await expect(run('get', { binding: 'MISSING' }, text('id'))).rejects.toThrow(MissingBinding)
    await run('get', binding, text('task_1'))
    expect(flow.get).toHaveBeenCalledWith('task_1')
    await Promise.all(
      [[{}, { id: 1 }], [{ locationHint: 1 }]].map(async (batch) => {
        await expect(run('createBatch', binding, json(batch))).rejects.toThrow(TypeError)
      }),
    )
    expect(flow.create).not.toHaveBeenCalled()
    expect(flow.createBatch).not.toHaveBeenCalled()
    expect(flow.get).toHaveBeenCalledOnce()
    expect(instance.sendEvent).not.toHaveBeenCalled()
  })
})

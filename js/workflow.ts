import { decodeWireText } from './abi.ts'
import {
  binding,
  isDisposable,
  isRecord,
  json,
  MissingBinding,
  type Invocation,
} from './invocation.ts'
import { decodeRpcJson, encodeRpcJson, type JsonValue } from './rpc.ts'

export const WORKFLOW_MAX_WAIT_MS = 157_788_000_000
export const WORKFLOW_MAX_RETRIES = 10_000
export const WORKFLOW_MAX_RETENTION_MS = 2_592_000_000
export const WORKFLOW_MAX_BATCH = 100

export interface WorkflowEventLike {
  readonly instanceId: string
  readonly workflowName: string
  readonly timestamp: Date
  readonly schedule?: { readonly cron: string; readonly scheduledTime: number }
  readonly payload: unknown
}

export interface WorkflowStepContextLike {
  readonly step: { readonly name: string; readonly count: number }
  readonly attempt: number
}

export interface WorkflowStepConfigLike {
  retries?: { limit: number; delay: number; backoff?: 'constant' | 'linear' | 'exponential' }
  timeout?: number
  sensitive?: 'output'
}

type WorkflowCallback = (context: WorkflowStepContextLike) => Promise<JsonValue>

export interface WorkflowStepLike {
  do(
    name: string,
    ...args:
      [callback: WorkflowCallback] | [config: WorkflowStepConfigLike, callback: WorkflowCallback]
  ): Promise<unknown>
  waitForEvent?(name: string, options: { type: string; timeout?: number }): Promise<unknown>
  sleep?(name: string, durationMs: number): Promise<void>
  sleepUntil?(name: string, timestampMs: number): Promise<void>
}

export interface WorkflowRun {
  readonly step: WorkflowStepLike
  readonly execute?: (input: JsonValue, context: WorkflowStepContextLike) => Promise<JsonValue>
}

export function workflowEvent(event: WorkflowEventLike) {
  const schedule = event.schedule
  return {
    instance_id: event.instanceId,
    workflow_name: event.workflowName,
    timestamp_ms: event.timestamp.getTime(),
    schedule: schedule ? { cron: schedule.cron, scheduled_time_ms: schedule.scheduledTime } : null,
    payload: event.payload ?? null,
  }
}

function hasMethod<K extends string>(
  value: unknown,
  key: K,
): value is Record<string, unknown> & Record<K, (...args: unknown[]) => Promise<unknown>> {
  return isRecord(value) && typeof value[key] === 'function'
}

function workflowName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/u.test(value))
    throw new TypeError('Invalid workflow instance ID or event type')
  return value
}

function stepName(name: unknown) {
  if (typeof name !== 'string' || name.length > 256)
    throw new TypeError('Invalid Workflow step name')
  for (const char of name)
    if (char.charCodeAt(0) < 32) throw new TypeError('Invalid Workflow step name')
  return name
}

function retentionOptions(value: unknown) {
  if (value === undefined) return {}
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid workflow retention')
  const { success_ms: successRetention, error_ms: errorRetention } = value
  for (const duration of [successRetention, errorRetention]) {
    if (
      duration !== undefined &&
      (typeof duration !== 'number' ||
        !Number.isInteger(duration) ||
        duration < 0 ||
        duration > WORKFLOW_MAX_RETENTION_MS)
    )
      throw new TypeError('Invalid workflow retention duration')
  }
  if (successRetention === undefined && errorRetention === undefined) return {}
  return {
    retention: {
      ...(successRetention !== undefined && { successRetention }),
      ...(errorRetention !== undefined && { errorRetention }),
    },
  }
}

function createOptions(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid workflow options')
  return {
    ...(value.id !== undefined && { id: workflowName(value.id) }),
    ...(value.params !== undefined && { params: value.params }),
    ...retentionOptions(value.retention),
  }
}

function batchOptions(value: unknown) {
  if (Array.isArray(value)) {
    const count = value.length
    if (count < 1 || count > WORKFLOW_MAX_BATCH) throw new TypeError('Invalid workflow batch')
    return { count, request: { instances: value.map(createOptions) } }
  }
  if (!isRecord(value) || value.id !== undefined || value.instances !== undefined)
    throw new TypeError('Invalid workflow batch')
  const { count } = value
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > WORKFLOW_MAX_BATCH
  )
    throw new TypeError('Invalid workflow batch size')
  return { count, request: { count, ...createOptions(value) } }
}

function checkedInstance(instance: unknown, expectedId?: string) {
  if (!isRecord(instance) || !hasMethod(instance, 'status'))
    throw new TypeError('Invalid workflow instance')
  const id = workflowName(instance.id)
  if (expectedId !== undefined && id !== expectedId)
    throw new TypeError('Unexpected workflow instance ID')
  return { id, instance }
}

function saveInstance(ctx: Invocation, { id, instance }: ReturnType<typeof checkedInstance>) {
  return { id, handle: ctx.save(instance).id }
}

function batchError(error: unknown, count: number) {
  if (
    !isRecord(error) ||
    typeof error.index !== 'number' ||
    !Number.isInteger(error.index) ||
    error.index < 0 ||
    error.index >= count ||
    typeof error.code !== 'number' ||
    !Number.isInteger(error.code) ||
    error.code < 0 ||
    error.code > 0xffff_ffff ||
    typeof error.message !== 'string'
  )
    throw new TypeError('Invalid workflow batch error')
  return {
    index: error.index,
    ...(error.id !== undefined && { id: workflowName(error.id) }),
    code: error.code,
    message: error.message,
  }
}

function stepConfig({
  retries,
  timeout,
  sensitive,
}: Record<string, unknown>): WorkflowStepConfigLike {
  const config: WorkflowStepConfigLike = {}
  if (retries !== undefined) {
    if (!isRecord(retries)) throw new TypeError('Invalid Workflow retries')
    const { limit, delay, backoff } = retries
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 0 ||
      limit > WORKFLOW_MAX_RETRIES ||
      typeof delay !== 'number' ||
      !Number.isSafeInteger(delay) ||
      delay < 0 ||
      (backoff !== undefined &&
        backoff !== 'constant' &&
        backoff !== 'linear' &&
        backoff !== 'exponential')
    )
      throw new TypeError('Invalid Workflow retries')
    config.retries = { limit, delay, ...(backoff !== undefined && { backoff }) }
  }
  if (timeout !== undefined) {
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1)
      throw new TypeError('Invalid Workflow step timeout')
    config.timeout = timeout
  }
  if (sensitive !== undefined) {
    if (sensitive !== 'output') throw new TypeError('Invalid Workflow sensitivity')
    config.sensitive = sensitive
  }
  return config
}

async function waitForEvent(
  step: WorkflowStepLike,
  name: string,
  request: unknown,
): Promise<Uint8Array> {
  if (!step.waitForEvent) throw new MissingBinding('No Workflow event API')
  if (!isRecord(request)) throw new TypeError('Invalid event wait')
  const type = workflowName(request.event_type)
  const timeout = request.timeout_ms
  if (
    timeout !== undefined &&
    (typeof timeout !== 'number' ||
      !Number.isInteger(timeout) ||
      timeout < 1000 ||
      timeout > WORKFLOW_MAX_WAIT_MS)
  )
    throw new TypeError('Invalid event timeout')
  const event = await step
    .waitForEvent(name, { type, ...(timeout !== undefined && { timeout }) })
    .catch((error: unknown) => {
      if (error instanceof Error && error.name === 'WorkflowTimeoutError')
        throw new DOMException('Workflow event timed out', 'TimeoutError')
      throw error
    })
  if (!isRecord(event) || event.type !== type || !(event.timestamp instanceof Date))
    throw new TypeError('Invalid Workflow event')
  const time = event.timestamp.getTime()
  if (!Number.isSafeInteger(time) || time < 0) throw new TypeError('Invalid Workflow event')
  return encodeRpcJson({
    event_type: type,
    timestamp_ms: time,
    payload: event.payload,
  })
}

interface Subscription {
  source: Disposable & { next(): Promise<unknown> }
  instanceId: string
  cursor: number
  done: boolean
}

function canReadEvents(source: Disposable): source is Subscription['source'] {
  return typeof Reflect.get(source, 'next') === 'function'
}

function subscriptionEvent(sub: Subscription, result: unknown) {
  if (!isRecord(result) || typeof result.done !== 'boolean')
    throw new TypeError('Invalid Workflow subscription result')
  if (result.done) {
    sub.done = true
    return json(null)
  }
  const event = result.value
  if (
    !isRecord(event) ||
    event.instanceId !== sub.instanceId ||
    typeof event.type !== 'string' ||
    typeof event.eventId !== 'number' ||
    !Number.isSafeInteger(event.eventId) ||
    event.eventId <= sub.cursor ||
    typeof event.timestamp !== 'number' ||
    !Number.isSafeInteger(event.timestamp) ||
    event.timestamp < 0
  )
    throw new TypeError('Invalid Workflow subscription event')
  const { params, output, ...fields } = event
  const encoded = encodeRpcJson({
    ...fields,
    ...(params !== undefined && { params }),
    ...(output !== undefined && { output }),
  })
  sub.cursor = event.eventId
  return encoded
}

export class WorkflowSubscriptions {
  private nextId = 1
  private readonly active = new Map<number, Subscription>()

  private async open(instance: unknown, body: Uint8Array) {
    if (!hasMethod(instance, 'subscribe')) throw new MissingBinding('No Workflow subscription API')
    const instanceId = workflowName(instance.id)
    const options = decodeRpcJson(body)
    if (!isRecord(options) || Array.isArray(options))
      throw new TypeError('Invalid Workflow subscription')
    const { cursor, filter } = options
    if (
      cursor !== undefined &&
      (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)
    )
      throw new TypeError('Invalid Workflow cursor')
    if (
      filter !== undefined &&
      (!Array.isArray(filter) || !filter.every((kind) => typeof kind === 'string'))
    )
      throw new TypeError('Invalid Workflow event filter')
    const source: unknown = await instance.subscribe({
      ...(cursor !== undefined && { cursor }),
      ...(filter !== undefined && { filter }),
    })
    if (!isDisposable(source)) throw new TypeError('Invalid Workflow subscription')
    if (!canReadEvents(source)) {
      source[Symbol.dispose]()
      throw new TypeError('Invalid Workflow subscription')
    }
    const id = this.nextId++
    this.active.set(id, { source, instanceId, cursor: cursor ?? -1, done: false })
    return json({ id })
  }

  async run(op: string, args: Record<string, unknown>, body: Uint8Array, ctx: Invocation) {
    if (op === 'workflow.subscription.open') return this.open(ctx.value(args.handle), body)
    const { id } = args
    if (typeof id !== 'number') throw new TypeError('Invalid Workflow subscription handle')
    const sub = this.active.get(id)
    if (!sub) throw new Error('Unknown Workflow subscription')
    if (op === 'workflow.subscription.close') {
      this.active.delete(id)
      sub.source[Symbol.dispose]()
      return new Uint8Array()
    }
    if (op !== 'workflow.subscription.next')
      throw new TypeError('Unknown Workflow subscription operation')
    if (sub.done) return json(null)
    const result = await sub.source.next()
    try {
      return subscriptionEvent(sub, result)
    } finally {
      if (isDisposable(result)) result[Symbol.dispose]()
    }
  }

  dispose() {
    for (const sub of this.active.values()) {
      try {
        sub.source[Symbol.dispose]()
      } catch (error) {
        console.error(error)
      }
    }
    this.active.clear()
  }
}

export async function runWorkflowCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (
    op === 'workflow.step' ||
    op === 'workflow.waitForEvent' ||
    op === 'workflow.sleep' ||
    op === 'workflow.sleepUntil'
  ) {
    const { workflow } = ctx
    if (!workflow) throw new MissingBinding('No active Workflow run')
    const name = stepName(args.name)
    const input = decodeRpcJson(body)
    if (op === 'workflow.waitForEvent') return waitForEvent(workflow.step, name, input)
    if (op === 'workflow.sleep' || op === 'workflow.sleepUntil') {
      const relative = op === 'workflow.sleep'
      const method = relative ? 'sleep' : 'sleepUntil'
      if (!workflow.step[method]) throw new MissingBinding('No Workflow sleep API')
      const max = relative ? WORKFLOW_MAX_WAIT_MS : 8_640_000_000_000_000
      if (typeof input !== 'number' || !Number.isInteger(input) || input < 0 || input > max)
        throw new TypeError('Invalid Workflow sleep time')
      await workflow.step[method](name, input)
      return new Uint8Array()
    }
    const { execute } = workflow
    if (!execute) throw new MissingBinding('Missing wb_handle_workflow_step export')
    const callback: WorkflowCallback = (context) => execute(input, context)
    const config = stepConfig(args)
    const result =
      config.retries || config.timeout || config.sensitive
        ? await workflow.step.do(name, config, callback)
        : await workflow.step.do(name, callback)
    return encodeRpcJson(result)
  }
  if (op === 'workflow.create' || op === 'workflow.createBatch' || op === 'workflow.get') {
    const workflow = binding(ctx.env, args.binding)
    if (!isRecord(workflow) || !hasMethod(workflow, 'create') || !hasMethod(workflow, 'get'))
      throw new TypeError('Invalid workflow binding')
    if (op === 'workflow.get') {
      const id = workflowName(decodeWireText(body))
      return json(saveInstance(ctx, checkedInstance(await workflow.get(id), id)))
    }
    const options = decodeRpcJson(body)
    if (op === 'workflow.create') {
      const request = createOptions(options)
      return json(saveInstance(ctx, checkedInstance(await workflow.create(request), request.id)))
    }
    if (!hasMethod(workflow, 'createBatch')) throw new TypeError('Invalid workflow batch')
    const { count, request } = batchOptions(options)
    const result: unknown = await workflow.createBatch(request)
    if (
      !isRecord(result) ||
      !Array.isArray(result.created) ||
      !Array.isArray(result.errors) ||
      result.created.length + result.errors.length !== count
    )
      throw new TypeError('Invalid workflow batch result')
    const errors = result.errors.map((error: unknown) => batchError(error, count))
    const failed = new Set<number>()
    for (const error of errors) {
      if (failed.has(error.index)) throw new TypeError('Duplicate workflow batch error index')
      failed.add(error.index)
      const expected = request.instances?.[error.index].id
      if (expected !== undefined && error.id !== undefined && expected !== error.id)
        throw new TypeError('Unexpected workflow batch error ID')
    }
    const successful = request.instances?.filter((_, index) => !failed.has(index))
    const created = result.created.map((item: unknown, index) =>
      checkedInstance(item, successful?.[index].id),
    )
    if (new Set(created.map((item) => item.id)).size !== created.length)
      throw new TypeError('Duplicate created workflow ID')
    return json({ created: created.map((item) => saveInstance(ctx, item)), errors })
  }

  const instance = ctx.value(args.handle)
  if (!isRecord(instance) || !hasMethod(instance, 'status'))
    throw new TypeError('Invalid workflow instance')
  switch (op) {
    case 'workflow.status': {
      const result: unknown = await instance.status()
      if (!isRecord(result) || typeof result.status !== 'string')
        throw new TypeError('Invalid workflow status')
      const { status, output, error, rollback } = result
      return encodeRpcJson({
        status,
        ...(output !== undefined && { output }),
        ...(error !== undefined && { error }),
        ...(rollback !== undefined && { rollback }),
      })
    }
    case 'workflow.sendEvent': {
      if (!hasMethod(instance, 'sendEvent')) throw new TypeError('Invalid workflow instance')
      const payload = decodeRpcJson(body)
      await instance.sendEvent({ type: workflowName(args.event_type), payload })
      break
    }
    case 'workflow.restartFrom': {
      if (!hasMethod(instance, 'restart')) throw new TypeError('Invalid workflow instance')
      const name = stepName(args.name)
      const { count, step_type: type } = args
      if (
        typeof count !== 'number' ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > 0xffff_ffff ||
        (type !== 'do' && type !== 'sleep' && type !== 'waitForEvent')
      )
        throw new TypeError('Invalid Workflow restart target')
      await instance.restart({ from: { name, count, type } })
      break
    }
    case 'workflow.terminateWithRollback': {
      if (!hasMethod(instance, 'terminate')) throw new TypeError('Invalid workflow instance')
      await instance.terminate({ rollback: true })
      break
    }
    case 'workflow.pause':
    case 'workflow.resume':
    case 'workflow.terminate':
    case 'workflow.restart': {
      const method = op.slice('workflow.'.length)
      if (!hasMethod(instance, method)) throw new TypeError('Invalid workflow instance')
      await instance[method]()
      break
    }
    default:
      throw new Error('Unknown workflow operation')
  }
  return new Uint8Array()
}

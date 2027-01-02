import { decodeWireText, isU32 } from './abi.ts'
import {
  binding,
  bindingMethod,
  hasMethod,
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

interface WorkflowRollbackOptions {
  rollback(context: {
    ctx: WorkflowStepContextLike
    error: Error
    output: JsonValue | undefined
  }): Promise<void>
  rollbackConfig: Pick<WorkflowStepConfigLike, 'retries' | 'timeout'>
}

export interface WorkflowStepLike {
  do(
    name: string,
    ...args:
      | [callback: WorkflowCallback]
      | [
          config: WorkflowStepConfigLike,
          callback: WorkflowCallback,
          rollback?: WorkflowRollbackOptions,
        ]
  ): Promise<unknown>
  waitForEvent?(name: string, options: { type: string; timeout?: number }): Promise<unknown>
  sleep?(name: string, durationMs: number): Promise<void>
  sleepUntil?(name: string, timestampMs: number): Promise<void>
}

type StepEntry = (input: JsonValue, context: WorkflowStepContextLike) => Promise<JsonValue>

export interface WorkflowRun {
  readonly step: WorkflowStepLike
  readonly execute?: StepEntry
  readonly rollback?: StepEntry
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

function workflowName(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Invalid workflow instance ID or event type')
  return value
}

function stepName(name: unknown) {
  if (typeof name !== 'string') throw new TypeError('Invalid Workflow step name')
  return name
}

function isCreateOptions(value: unknown): value is Record<string, unknown> & { id?: string } {
  if (!isRecord(value)) return false
  const { id, retention, locationHint } = value
  if (id !== undefined && typeof id !== 'string') return false
  if (locationHint !== undefined && typeof locationHint !== 'string') return false
  if (retention === undefined) return true
  if (!isRecord(retention)) return false
  return Object.entries(retention).every(
    ([key, ms]) =>
      (key === 'successRetention' || key === 'errorRetention') && typeof ms === 'number',
  )
}

function batchOptions(value: unknown) {
  if (Array.isArray(value)) {
    if (!value.every(isCreateOptions)) throw new TypeError('Invalid workflow batch')
    return { count: value.length, request: { instances: value }, instances: value }
  }
  if (!isCreateOptions(value) || value.id !== undefined || value.instances !== undefined)
    throw new TypeError('Invalid workflow batch')
  const { count } = value
  if (typeof count !== 'number' || !Number.isInteger(count))
    throw new TypeError('Invalid workflow batch size')
  return { count, request: value, instances: undefined }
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
    !isU32(error.index) ||
    error.index >= count ||
    !isU32(error.code) ||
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

function isStepConfig(value: unknown): value is WorkflowStepConfigLike {
  if (!isRecord(value)) return false
  const { retries, timeout, sensitive } = value
  if (timeout !== undefined && !Number.isSafeInteger(timeout)) return false
  if (sensitive !== undefined && sensitive !== 'output') return false
  if (retries === undefined) return true
  if (
    !isRecord(retries) ||
    !Number.isInteger(retries.limit) ||
    !Number.isSafeInteger(retries.delay)
  )
    return false
  const { backoff } = retries
  return (
    backoff === undefined ||
    backoff === 'constant' ||
    backoff === 'linear' ||
    backoff === 'exponential'
  )
}

function checkWait(request: unknown): asserts request is { type: string; timeout?: number } {
  if (!isRecord(request) || typeof request.type !== 'string')
    throw new TypeError('Invalid event wait')
  if (request.timeout !== undefined && !Number.isSafeInteger(request.timeout))
    throw new TypeError('Invalid event timeout')
}

async function waitForEvent(
  step: WorkflowStepLike,
  name: string,
  request: unknown,
): Promise<Uint8Array> {
  if (!step.waitForEvent) throw new MissingBinding('No Workflow event API')
  checkWait(request)
  const { type } = request
  const event = await step.waitForEvent(name, request).catch((error: unknown) => {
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
    if (!isRecord(options)) throw new TypeError('Invalid Workflow subscription')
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
      if (typeof input !== 'number' || !Number.isInteger(input))
        throw new TypeError('Invalid Workflow sleep time')
      await workflow.step[method](name, input)
      return new Uint8Array()
    }
    const { execute, rollback } = workflow
    if (!execute) throw new MissingBinding('Missing wb_handle_workflow_step export')
    const callback: WorkflowCallback = (context) => execute(input, context)
    const { config, rollback: rollbackConfig } = args
    if (config !== undefined && !isStepConfig(config))
      throw new TypeError('Invalid Workflow step config')
    if (rollbackConfig !== undefined) {
      if (!rollback) throw new MissingBinding('Missing wb_handle_workflow_rollback export')
      if (!isStepConfig(rollbackConfig) || rollbackConfig.sensitive !== undefined)
        throw new TypeError('Invalid Workflow rollback config')
      return encodeRpcJson(
        await workflow.step.do(name, config ?? {}, callback, {
          rollbackConfig,
          async rollback({ ctx: context, error, output }) {
            await rollback(
              {
                input,
                error: { name: error.name, message: error.message },
                output: output === undefined ? null : { value: output },
              },
              context,
            )
          },
        }),
      )
    }
    const result = config
      ? await workflow.step.do(name, config, callback)
      : await workflow.step.do(name, callback)
    return encodeRpcJson(result)
  }
  if (op === 'workflow.deleteBatch') {
    const { ids } = args
    if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string'))
      throw new TypeError('Invalid workflow IDs')
    return encodeRpcJson(await bindingMethod(binding(ctx.env, args.binding), 'deleteBatch')(ids))
  }
  if (op === 'workflow.create' || op === 'workflow.createBatch' || op === 'workflow.get') {
    const workflow = binding(ctx.env, args.binding)
    if (op === 'workflow.get') {
      const id = workflowName(decodeWireText(body))
      return json(saveInstance(ctx, checkedInstance(await bindingMethod(workflow, 'get')(id), id)))
    }
    const options = decodeRpcJson(body)
    if (op === 'workflow.create') {
      if (!isCreateOptions(options)) throw new TypeError('Invalid workflow options')
      const instance = await bindingMethod(workflow, 'create')(options)
      return json(saveInstance(ctx, checkedInstance(instance, options.id)))
    }
    const { count, request, instances } = batchOptions(options)
    const result = await bindingMethod(workflow, 'createBatch')(request)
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
      const expected = instances?.[error.index].id
      if (expected !== undefined && error.id !== undefined && expected !== error.id)
        throw new TypeError('Unexpected workflow batch error ID')
    }
    const successful = instances?.filter((_, index) => !failed.has(index))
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
    case 'workflow.delete':
      if (instance.id !== workflowName(args.id))
        throw new TypeError('Unexpected workflow instance ID')
      await bindingMethod(instance, 'delete')()
      break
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

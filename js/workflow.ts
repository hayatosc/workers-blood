import { decodeWireText } from './abi.ts'
import { binding, isRecord, json, type Invocation } from './invocation.ts'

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

function createOptions(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid workflow options')
  return {
    ...(value.id !== undefined && { id: workflowName(value.id) }),
    ...(value.params !== undefined && { params: value.params }),
  }
}

function saveInstance(ctx: Invocation, instance: unknown) {
  if (!isRecord(instance) || !hasMethod(instance, 'status'))
    throw new TypeError('Invalid workflow instance')
  return { id: workflowName(instance.id), handle: ctx.save(instance).id }
}

function batchError(error: unknown, count: number) {
  if (
    !isRecord(error) ||
    typeof error.index !== 'number' ||
    !Number.isInteger(error.index) ||
    error.index < 0 ||
    error.index >= count ||
    !Number.isSafeInteger(error.code) ||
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

export async function runWorkflowCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'workflow.create' || op === 'workflow.createBatch' || op === 'workflow.get') {
    const workflow = binding(ctx.env, args.binding)
    if (!isRecord(workflow) || !hasMethod(workflow, 'create') || !hasMethod(workflow, 'get'))
      throw new TypeError('Invalid workflow binding')
    if (op === 'workflow.get')
      return json(saveInstance(ctx, await workflow.get(workflowName(decodeWireText(body)))))
    const options: unknown = JSON.parse(decodeWireText(body))
    if (op === 'workflow.create')
      return json(saveInstance(ctx, await workflow.create(createOptions(options))))
    if (
      !hasMethod(workflow, 'createBatch') ||
      !Array.isArray(options) ||
      options.length < 1 ||
      options.length > 100
    )
      throw new TypeError('Invalid workflow batch')
    const instances = options.map(createOptions)
    const result: unknown = await workflow.createBatch({ instances })
    if (
      !isRecord(result) ||
      !Array.isArray(result.created) ||
      !Array.isArray(result.errors) ||
      result.created.length + result.errors.length !== instances.length
    )
      throw new TypeError('Invalid workflow batch result')
    const errors = result.errors.map((error: unknown) => batchError(error, instances.length))
    if (new Set(errors.map((error) => error.index)).size !== errors.length)
      throw new TypeError('Duplicate workflow batch error index')
    return json({ created: result.created.map((item: unknown) => saveInstance(ctx, item)), errors })
  }

  const instance = ctx.value(args.handle)
  if (!isRecord(instance) || !hasMethod(instance, 'status'))
    throw new TypeError('Invalid workflow instance')
  switch (op) {
    case 'workflow.status': {
      const result: unknown = await instance.status()
      if (!isRecord(result) || typeof result.status !== 'string')
        throw new TypeError('Invalid workflow status')
      return json({
        status: result.status,
        output: result.output,
        error: result.error,
        rollback: result.rollback,
      })
    }
    case 'workflow.sendEvent': {
      if (!hasMethod(instance, 'sendEvent')) throw new TypeError('Invalid workflow instance')
      const payload: unknown = JSON.parse(decodeWireText(body))
      await instance.sendEvent({ type: workflowName(args.event_type), payload })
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

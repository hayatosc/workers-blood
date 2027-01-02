import { decodeWireText } from './abi.ts'
import { binding, bindingMethod, encodeHostJson, isRecord, type Invocation } from './invocation.ts'

function progressFields(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) return value
  const copy = { ...value }
  for (const key of ['processedUpToDatetime', 'processedUpToMutation']) {
    const item = copy[key]
    if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)
      copy[key] = String(item)
  }
  return copy
}

function queryOptions(args: Record<string, unknown>) {
  const { binding: _, ...options } = args
  return options
}

export async function runVectorizeCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  const index = binding(ctx.env, args.binding)
  if (op === 'vectorize.describe') {
    return encodeHostJson(progressFields(await bindingMethod(index, 'describe')()))
  }
  const payload: unknown = JSON.parse(decodeWireText(body))
  switch (op) {
    case 'vectorize.insert':
      return encodeHostJson(await bindingMethod(index, 'insert')(payload))
    case 'vectorize.upsert':
      return encodeHostJson(await bindingMethod(index, 'upsert')(payload))
    case 'vectorize.get_by_ids':
      return encodeHostJson(await bindingMethod(index, 'getByIds')(payload))
    case 'vectorize.delete_by_ids':
      return encodeHostJson(await bindingMethod(index, 'deleteByIds')(payload))
    case 'vectorize.query':
      return encodeHostJson(await bindingMethod(index, 'query')(payload, queryOptions(args)))
    case 'vectorize.query_by_id':
      return encodeHostJson(await bindingMethod(index, 'queryById')(payload, queryOptions(args)))
    default:
      throw new Error('Unknown Vectorize operation')
  }
}

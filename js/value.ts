import {
  cancelUnused,
  decodePlainJson,
  isBindingTarget,
  isRecord,
  json,
  type Invocation,
} from './invocation.ts'

/** Own properties of plain objects, and inherited ones too where a class defines them. */
export function member(target: unknown, key: unknown): unknown {
  if (!isBindingTarget(target) || typeof key !== 'string')
    throw new TypeError('Missing value property')
  const parent: unknown = Object.getPrototypeOf(target)
  const plain = parent === null || parent === Object.prototype
  if (!(plain ? Object.hasOwn(target, key) : key in target))
    throw new TypeError('Missing value property')
  return Reflect.get(target, key)
}

function isByteStream(value: unknown): value is ReadableStream<Uint8Array> {
  return value instanceof ReadableStream
}

/** Calls `use` with the decoded arguments. A stream that a failed call left unread is cancelled. */
async function withArguments<T>(
  list: unknown,
  body: Uint8Array,
  ctx: Invocation,
  use: (input: unknown[]) => T,
): Promise<Awaited<T>> {
  if (!Array.isArray(list)) throw new TypeError('Invalid call arguments')
  let offset = 0
  const take = (size: unknown) => {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
      throw new TypeError('Invalid call arguments')
    const end = offset + size
    if (end > body.length) throw new TypeError('Invalid call arguments')
    const bytes = body.slice(offset, end)
    offset = end
    return bytes
  }
  const taken: ReadableStream<Uint8Array>[] = []
  const decode = (arg: unknown) => {
    if (!isRecord(arg)) throw new TypeError('Invalid call arguments')
    switch (arg.kind) {
      case 'json':
        return decodePlainJson(take(arg.size))
      case 'bytes':
        return take(arg.size)
      case 'value':
        return ctx.value(arg.id)
      case 'stream':
        if (typeof arg.id !== 'number') throw new TypeError('Invalid call arguments')
        taken.push(ctx.streams.take(arg.id))
        return taken.at(-1)
      case 'undefined':
        return undefined
      default:
        throw new TypeError('Invalid call arguments')
    }
  }
  try {
    return await use(list.map(decode))
  } catch (error) {
    for (const stream of taken) void cancelUnused(stream)
    throw error
  }
}

/** `workers.host.JsValue`: reaching JavaScript that has no typed operation of its own. */
export async function runValueCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'value.global') return json(ctx.save(member(globalThis, args.name)))
  const target = ctx.value(args.id)
  switch (op) {
    case 'value.call': {
      const method = args.key === undefined ? target : member(target, args.key)
      if (typeof method !== 'function') throw new TypeError('value is not a function')
      const receiver = method === target ? undefined : target
      const call = (input: unknown[]): unknown => Reflect.apply(method, receiver, input)
      return json(ctx.save(await withArguments(args.args, body, ctx, call)))
    }
    case 'value.construct': {
      if (typeof target !== 'function') throw new TypeError('value is not a constructor')
      // In an array, since a promise would otherwise be awaited and lose its class.
      const create = (input: unknown[]): unknown[] => [Reflect.construct(target, input)]
      const [made] = await withArguments(args.args, body, ctx, create)
      return json(ctx.save(made))
    }
    case 'value.bytes':
      if (target instanceof ArrayBuffer) return new Uint8Array(target)
      if (!ArrayBuffer.isView(target)) throw new TypeError('value is not bytes')
      return new Uint8Array(target.buffer, target.byteOffset, target.byteLength)
    case 'value.stream':
      if (!isByteStream(target)) throw new TypeError('value is not a stream')
      return json(ctx.streams.add(target))
    default:
      throw new Error('Unknown value operation')
  }
}

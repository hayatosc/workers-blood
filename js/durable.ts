import { decodeWireText } from './abi.ts'
import { binding, isRecord, json, type Invocation } from './invocation.ts'

interface Namespace {
  idFromName(name: string): unknown
  idFromString(text: string): unknown
  newUniqueId(): unknown
  jurisdiction(scope: string): unknown
  get(id: unknown, options?: { locationHint: string }): unknown
}

function isNamespace(value: unknown): value is Namespace {
  return (
    (isRecord(value) || typeof value === 'function') &&
    'idFromName' in value &&
    typeof value.idFromName === 'function' &&
    'get' in value &&
    typeof value.get === 'function'
  )
}

function scopedNamespace(ctx: Invocation, args: Record<string, unknown>): Namespace {
  const ns = binding(ctx.env, args.binding)
  if (!isNamespace(ns)) throw new TypeError('Invalid Durable Object namespace')
  const scope = args.jurisdiction
  if (scope === undefined || scope === null) return ns
  if (scope !== 'eu' && scope !== 'us' && scope !== 'fedramp')
    throw new TypeError('Invalid Durable Object jurisdiction')
  const scoped = ns.jurisdiction(scope)
  if (!isNamespace(scoped)) throw new TypeError('Invalid Durable Object namespace')
  return scoped
}

const hints = new Set([
  'wnam',
  'enam',
  'sam',
  'weur',
  'eeur',
  'apac',
  'apac-ne',
  'apac-se',
  'oc',
  'afr',
  'me',
])
const reserved = new Set([
  'prototype',
  'then',
  'dup',
  'id',
  'name',
  'fetch',
  'connect',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
])

class DurableId {
  readonly #ns: Namespace
  readonly #id: unknown

  constructor(ns: Namespace, id: unknown) {
    this.#ns = ns
    this.#id = id
  }

  get(hint: unknown): DurableStub {
    if (hint === undefined || hint === null) return new DurableStub(this.#ns.get(this.#id))
    if (typeof hint !== 'string' || !hints.has(hint)) throw new TypeError('Invalid location hint')
    return new DurableStub(this.#ns.get(this.#id, { locationHint: hint }))
  }
}

type Stub = Record<string, unknown> & { fetch(request: Request): Promise<Response> }

function isStub(value: unknown): value is Stub {
  return (
    (isRecord(value) || typeof value === 'function') &&
    'fetch' in value &&
    typeof value.fetch === 'function'
  )
}

class DurableStub {
  readonly #stub: Stub

  constructor(stub: unknown) {
    if (!isStub(stub)) throw new TypeError('Invalid Durable Object stub')
    this.#stub = stub
  }

  fetch(request: Request): Promise<Response> {
    return this.#stub.fetch(request)
  }

  rpc(method: unknown, body: Uint8Array): unknown {
    const proto: unknown = Object.getPrototypeOf(this.#stub)
    if (
      typeof method !== 'string' ||
      !/^[a-zA-Z_$][\w$]*$/.test(method) ||
      method in Function.prototype ||
      reserved.has(method) ||
      (isRecord(proto) && method in proto)
    )
      throw new TypeError('Invalid Durable Object method')
    const args: unknown = JSON.parse(decodeWireText(body))
    if (!Array.isArray(args)) throw new TypeError('Invalid RPC arguments')
    const fn = this.#stub[method]
    if (typeof fn !== 'function') throw new TypeError('Missing Durable Object method')
    return Reflect.apply(fn, this.#stub, args)
  }
}

function isNativeId(value: unknown): value is { toString(): string } {
  return isRecord(value) && typeof value.toString === 'function'
}

function validId(text: unknown): text is string {
  return typeof text === 'string' && /^[0-9a-fA-F]{64}$/.test(text)
}

export async function runDurableCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'durable.rpc') {
    const stub = ctx.value(args.id)
    if (!(stub instanceof DurableStub)) throw new TypeError('Invalid Durable Object stub')
    return json(await stub.rpc(args.method, body))
  }
  if (op === 'durable.stub') {
    const ref = ctx.value(args.id)
    if (!(ref instanceof DurableId)) throw new TypeError('Invalid Durable Object ID handle')
    return json(ctx.save(ref.get(args.location_hint)))
  }
  const ns = scopedNamespace(ctx, args)
  let id: unknown
  switch (op) {
    case 'durable.get':
      if (typeof args.name !== 'string') throw new TypeError('Invalid Durable Object name')
      return json(ctx.save(new DurableId(ns, ns.idFromName(args.name)).get(args.location_hint)))
    case 'durable.idFromName':
      if (typeof args.value !== 'string') throw new TypeError('Invalid Durable Object name')
      id = ns.idFromName(args.value)
      break
    case 'durable.idFromString':
      if (!validId(args.value)) throw new TypeError('Invalid Durable Object ID')
      id = ns.idFromString(args.value)
      break
    case 'durable.newUniqueId':
      id = ns.newUniqueId()
      break
    default:
      throw new Error('Unknown Durable Object operation')
  }
  if (!isNativeId(id)) throw new TypeError('Invalid Durable Object ID')
  const text = id.toString()
  if (!validId(text)) throw new TypeError('Invalid Durable Object ID')
  return json({ ...ctx.save(new DurableId(ns, id)), text })
}

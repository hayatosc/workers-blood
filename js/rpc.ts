import { decodeWireText } from './abi.ts'
import { binding, isRecord, json, type Invocation } from './invocation.ts'

function checkNumber(value: number) {
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
    throw new TypeError('Invalid RPC number')
}

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export function decodeRpcJson(bytes: Uint8Array): JsonValue {
  const value: unknown = JSON.parse(decodeWireText(bytes))
  checkJson(value, new Set())
  return value
}

function isDisposable(value: unknown): value is Disposable {
  return (
    (isRecord(value) || typeof value === 'function') &&
    Symbol.dispose in value &&
    typeof value[Symbol.dispose] === 'function'
  )
}

function checkJson(value: unknown, parents: Set<object>): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    checkNumber(value)
    return
  }
  if (!isRecord(value) || parents.has(value)) throw new TypeError('Invalid RPC value')
  const proto: unknown = Object.getPrototypeOf(value)
  const array = Array.isArray(value)
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
    throw new TypeError('Invalid RPC object')
  parents.add(value)
  const keys = Reflect.ownKeys(value).filter(
    (key) => key !== Symbol.dispose || !isDisposable(value),
  )
  if (array && keys.length !== value.length + 1) throw new TypeError('Invalid RPC array')
  for (const [index, key] of keys.entries()) {
    if (array && key === 'length') continue
    if (array && key !== String(index)) throw new TypeError('Invalid RPC index')
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !property?.enumerable || !('value' in property))
      throw new TypeError('Invalid RPC property')
    checkJson(property.value, parents)
  }
  parents.delete(value)
}

export function encodeRpcJson(value: unknown): Uint8Array {
  checkJson(value, new Set())
  return json(value)
}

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

type Stub = Record<string, unknown> & { fetch(request: Request): Promise<Response> }

function isStub(value: unknown): value is Stub {
  return (
    (isRecord(value) || typeof value === 'function') &&
    'fetch' in value &&
    typeof value.fetch === 'function'
  )
}

export class RpcStub {
  readonly #stub: Stub
  readonly kind: 'Durable Object' | 'Service'

  constructor(stub: unknown, kind: 'Durable Object' | 'Service') {
    if (!isStub(stub)) throw new TypeError(`Invalid ${kind} stub`)
    this.#stub = stub
    this.kind = kind
  }

  fetch(request: Request): Promise<Response> {
    return this.#stub.fetch(request)
  }

  async rpc(method: unknown, body: Uint8Array): Promise<Uint8Array> {
    const proto: unknown = Object.getPrototypeOf(this.#stub)
    if (
      typeof method !== 'string' ||
      !/^[a-zA-Z_$][\w$]*$/.test(method) ||
      method in Function.prototype ||
      reserved.has(method) ||
      (isRecord(proto) && method in proto)
    )
      throw new TypeError(`Invalid ${this.kind} method`)
    const args = decodeRpcJson(body)
    if (!Array.isArray(args)) throw new TypeError('Invalid RPC arguments')
    const fn = this.#stub[method]
    if (typeof fn !== 'function') throw new TypeError(`Missing ${this.kind} method`)
    const result: unknown = await Reflect.apply(fn, this.#stub, args)
    try {
      return encodeRpcJson(result ?? null)
    } finally {
      if (isDisposable(result)) result[Symbol.dispose]()
    }
  }
}

export function openService(
  invocation: Invocation,
  name: unknown,
  loopback?: { exports: unknown; props: Uint8Array },
): Uint8Array {
  const source = loopback ? loopback.exports : invocation.env
  if (!isRecord(source)) throw new TypeError('Missing service exports')
  let service = binding(source, name)
  if (loopback && loopback.props.length) {
    if (typeof service !== 'function') throw new TypeError('Invalid service factory')
    const props = decodeRpcJson(loopback.props)
    service = Reflect.apply(service, source, [{ props }])
  }
  return json(invocation.save(new RpcStub(service, 'Service')))
}
